/**
 * The table of the SQL stores: how each database defines it, and how a row
 * becomes a record. This module is internal: only the stores of idempot-js use
 * it, and it can change in each release. It must not import a database driver.
 *
 * @typedef {import("./store/interface.js").IdempotencyRecord} IdempotencyRecord
 * @typedef {import("./store/interface.js").LookupResult} LookupResult
 * @typedef {import("./store/interface.js").StoredResponse} StoredResponse
 */

import { IdempotencyKeyExistsError } from "./errors.js";
import { toLoggable } from "./to-loggable.js";

// lookup() reads by fingerprint, and the purge reads by expires_at.
const INDEXED_COLUMNS = ["fingerprint", "expires_at"];

const ER_NO_SUCH_TABLE = 1146;

const ER_LOCK_DEADLOCK = 1213;

/** ER_LOCK_WAIT_TIMEOUT and ER_LOCK_DEADLOCK, the lock errors in `errno` */
export const MYSQL_LOCK_ERRORS = [1205, ER_LOCK_DEADLOCK];

const MAX_DEADLOCK_ATTEMPTS = 3;

/** lock_not_available, the PostgreSQL error after `lock_timeout` */
export const POSTGRES_LOCK_NOT_AVAILABLE = "55P03";

const DUPLICATE_KEY_CODES = [
  "SQLITE_CONSTRAINT_PRIMARYKEY",
  // MySQL: mysql2 has the name in code, and Bun has the number in errno.
  "ER_DUP_ENTRY",
  1062,
  // PostgreSQL: pg has it in code, and Bun has it in errno.
  "23505"
];

// A driver can give an error without a code.
const DUPLICATE_KEY_MESSAGES = [
  "UNIQUE constraint failed",
  "Duplicate entry",
  "duplicate key value violates"
];

/**
 * Tells if a database rejected an INSERT because the key exists.
 * @param {any} error - from any of the drivers
 * @returns {boolean}
 */
function isDuplicateKeyError(error) {
  const message = String(error?.message);
  return (
    DUPLICATE_KEY_CODES.includes(error?.code) ||
    DUPLICATE_KEY_CODES.includes(error?.errno) ||
    DUPLICATE_KEY_MESSAGES.some((text) => message.includes(text))
  );
}

/**
 * The error that startProcessing() must throw when its INSERT fails.
 * @param {any} error - from any of the drivers
 * @param {string} key - the key of the claim
 * @returns {any} an IdempotencyKeyExistsError if the key exists, or else the
 *   same error
 */
export function toClaimError(error, key) {
  return isDuplicateKeyError(error)
    ? new IdempotencyKeyExistsError(`Idempotency key already exists: ${key}`, {
        cause: error
      })
    : error;
}

/**
 * Convert a row of the table to a record.
 * @param {any} row - from any of the drivers
 * @returns {IdempotencyRecord | null} null without a row
 */
export function toRecord(row) {
  if (!row) {
    return null;
  }

  // Some drivers return a JSON column as an object.
  const headers = row.response_headers || "{}";
  return {
    key: row.key,
    fingerprint: row.fingerprint,
    status: row.status,
    response: row.response_status
      ? {
          status: row.response_status,
          headers: typeof headers === "string" ? JSON.parse(headers) : headers,
          body: row.response_body
        }
      : undefined,
    // Some drivers return a BIGINT as text.
    expiresAt: Number(row.expires_at)
  };
}

/**
 * Convert a response to values for the table. `toRecord` reverses this.
 * @param {StoredResponse} response
 * @returns {[status: number, headers: string, body: string]} the values of
 *   `response_status`, `response_headers` and `response_body`, in this order
 */
export function toResponseValues({ status, headers, body }) {
  return [status, JSON.stringify(headers), body];
}

/**
 * Find the records of a lookup in the rows that match the key or the
 * fingerprint.
 * @param {any[]} rows
 * @param {string} key
 * @param {string} fingerprint
 * @returns {LookupResult}
 */
export function selectRecords(rows, key, fingerprint) {
  // The key is unique, but rows of concurrent requests can have the same
  // fingerprint. Each of them leads to the same decision, so use the first.
  const keyRow = rows.find((row) => row.key === key);
  const fingerprintRow = rows.find((row) => row.fingerprint === fingerprint);
  const byKey = toRecord(keyRow);
  return {
    byKey,
    byFingerprint: fingerprintRow === keyRow ? byKey : toRecord(fingerprintRow)
  };
}

/** Creates the table and its indexes in SQLite, if they do not exist. */
export const SQLITE_SCHEMA = `
  CREATE TABLE IF NOT EXISTS idempotency_records (
    key TEXT PRIMARY KEY,
    fingerprint TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('processing', 'complete')),
    response_status INTEGER,
    response_headers TEXT,
    response_body TEXT,
    expires_at INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_fingerprint
    ON idempotency_records(fingerprint);

  CREATE INDEX IF NOT EXISTS idx_expires_at
    ON idempotency_records(expires_at);
`;

/**
 * Create the table in MySQL if it does not exist. If it exists, only log which
 * of its indexes are missing. A call can fail with one of MYSQL_LOCK_ERRORS
 * while another instance creates the table.
 * @param {(sql: string) => Promise<any>} query - runs a statement on the
 *   connection of the setup, and returns the rows. The lock limit of this
 *   session changes, so do not use the connection for other work.
 * @param {{tableName: string, isClosed: () => boolean}} options - nothing is
 *   logged if the store is closed
 * @returns {Promise<void>}
 */
export async function prepareMysqlTable(query, { tableName, isClosed }) {
  // Without this limit, a blocked statement stays on the server after the
  // connection closes.
  await query("SET SESSION lock_wait_timeout = 1");
  /** @type {any[]} */
  let indexes;
  try {
    indexes = await query(`SHOW INDEX FROM \`${tableName}\``);
  } catch (error) {
    if (error?.errno !== ER_NO_SUCH_TABLE) {
      throw error;
    }
    await query(`
      CREATE TABLE IF NOT EXISTS \`${tableName}\` (
        \`key\` VARCHAR(255) COLLATE utf8mb4_bin PRIMARY KEY,
        fingerprint VARCHAR(255) NOT NULL,
        status VARCHAR(50) NOT NULL,
        response_status INT,
        response_headers TEXT,
        response_body MEDIUMTEXT,
        expires_at BIGINT NOT NULL,
        INDEX idx_fingerprint (fingerprint),
        INDEX idx_expires_at (expires_at)
      ) DEFAULT CHARSET = utf8mb4`);
    return;
  }

  const missing = INDEXED_COLUMNS.filter(
    (column) =>
      !indexes.some(
        (row) => row.Column_name === column && Number(row.Seq_in_index) === 1
      )
  );
  // CREATE INDEX can block the table for all instances, so an administrator
  // must choose the time.
  if (missing.length > 0 && !isClosed()) {
    console.error(
      `The idempotency store is slower, because the table ${tableName} has no index on: ${missing.join(", ")}`
    );
  }
}

/**
 * Run a statement on MySQL, and run it again if MySQL undoes it because of a
 * deadlock. After three deadlocks, or after another error, throw the error.
 * @template T
 * @param {() => Promise<T>} run - sends the statement. MySQL undoes the full
 *   transaction, so do not send a statement that is only a part of one.
 * @returns {Promise<T>} the result of the run that succeeds
 */
export async function retryOnMysqlDeadlock(run) {
  for (let attempt = 1; attempt < MAX_DEADLOCK_ATTEMPTS; attempt++) {
    try {
      return await run();
    } catch (error) {
      if (error?.errno !== ER_LOCK_DEADLOCK) {
        throw error;
      }
    }
  }
  return run();
}

/**
 * The statement that creates the table in PostgreSQL if it does not exist. The
 * indexes are not part of it, because they need a lock on an existing table.
 * @param {string} table - the name in SQL, quoted and with a schema if necessary
 * @returns {string}
 */
export function createPostgresTableSql(table) {
  return `CREATE TABLE IF NOT EXISTS ${table} (
    key TEXT PRIMARY KEY,
    fingerprint TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('processing', 'complete')),
    response_status INTEGER,
    response_headers TEXT,
    response_body TEXT,
    expires_at BIGINT NOT NULL
  )`;
}

/**
 * The indexes that the table in PostgreSQL still needs.
 * @param {string[]} existing - names of the indexes that exist. Other names
 *   have no effect.
 * @returns {Array<{name: string, column: string}>}
 */
function missingPostgresIndexes(existing) {
  return INDEXED_COLUMNS.map((column) => ({
    name: `idx_${column}`,
    column
  })).filter(({ name }) => !existing.includes(name));
}

// The wait for the lock of an index blocks the writes of all instances, so keep
// it well below the default store timeout of the middlewares (500 ms).
const INDEX_LOCK_TIMEOUT_MS = 100;

/**
 * Create the indexes that the table in PostgreSQL still needs, with one attempt
 * for each. If one of them is still missing after that, or if the store cannot
 * find that out, log the cause. Operations do not have to wait for this.
 * @param {string[]} existing - names of the indexes that exist
 * @param {Object} options
 * @param {string} options.table - the name in SQL, as for createPostgresTableSql
 * @param {(statement: string, lockTimeoutMs: number) => Promise<any>} options.create -
 *   runs a CREATE INDEX statement that waits for its lock for at most
 *   `lockTimeoutMs`
 * @param {() => Promise<string[]>} options.findIndexes - gives the names of the
 *   indexes that exist now
 * @param {() => boolean} options.isClosed - nothing is logged if the store is
 *   closed
 * @returns {Promise<void>} never rejects
 */
export async function createPostgresIndexes(
  existing,
  { table, create, findIndexes, isClosed }
) {
  let failure;
  // Without IF NOT EXISTS, which hides that another table uses the name.
  for (const { name, column } of missingPostgresIndexes(existing)) {
    try {
      await create(
        `CREATE INDEX ${name} ON ${table}(${column})`,
        INDEX_LOCK_TIMEOUT_MS
      );
    } catch (error) {
      failure = error;
    }
  }
  if (!failure) {
    return;
  }

  /** @type {(message: string, error: unknown) => void} */
  const report = (message, error) => {
    if (!isClosed()) {
      console.error(message, toLoggable(error));
    }
  };
  try {
    // Another instance can create the indexes at the same time.
    const missing = missingPostgresIndexes(await findIndexes());
    if (missing.length > 0) {
      const names = missing.map(({ name }) => name).join(", ");
      report(
        `The idempotency store is slower, because indexes are missing: ${names}`,
        failure
      );
    }
  } catch (error) {
    report("Failed to look for the indexes of the idempotency table:", error);
  }
}

/**
 * The limit for the wait for a write lock in SQLite. The drivers are
 * synchronous, so the wait blocks the event loop, and the waits of concurrent
 * operations add up. With this value, the three attempts of a single lookup and
 * the delays between them take approximately the default store timeout of the
 * middlewares (500 ms).
 */
export const SQLITE_BUSY_TIMEOUT_MS = 100;

const SAVE_RETRY_LIMIT_MS = 5000;
const SAVE_RETRY_DELAY_MS = 50;

/**
 * Saves the responses of one SQLite store while another connection can hold the
 * write lock. If a response is not saved, a later retry of the client runs the
 * handler again. So a save gets more time than the other operations.
 */
export class SqliteSaves {
  /** @type {Set<Promise<unknown>>} */
  #pending = new Set();

  /**
   * Run an attempt now, and run it again while it fails with `SQLITE_BUSY`, for
   * at most 5 seconds. The event loop runs between the attempts.
   * @template T
   * @param {() => T | Promise<T>} attempt - must write nothing if it fails with
   *   `SQLITE_BUSY`. It must not wait for the lock, because that blocks the
   *   event loop.
   * @returns {Promise<T>}
   */
  async run(attempt) {
    const save = this.#retryWhileLocked(attempt);
    this.#pending.add(save);
    try {
      return await save;
    } finally {
      this.#pending.delete(save);
    }
  }

  /**
   * Close the database when no save is in progress, also if a save starts during
   * the wait. Without a save, this closes the database before it returns,
   * because an application can stop the process without a wait for close().
   * @param {() => void} closeDatabase
   * @returns {Promise<void>}
   */
  async finish(closeDatabase) {
    while (this.#pending.size > 0) {
      await Promise.allSettled(this.#pending);
    }
    closeDatabase();
  }

  /**
   * @template T
   * @param {() => T | Promise<T>} attempt
   * @returns {Promise<T>}
   */
  async #retryWhileLocked(attempt) {
    const deadline = Date.now() + SAVE_RETRY_LIMIT_MS;
    for (;;) {
      try {
        return await attempt();
      } catch (error) {
        if (error?.code !== "SQLITE_BUSY" || Date.now() >= deadline) {
          throw error;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, SAVE_RETRY_DELAY_MS));
    }
  }
}
