/**
 * @typedef {import("@idempot/core").IdempotencyRecord} IdempotencyRecord
 * @typedef {import("@idempot/core").IdempotencyStore} IdempotencyStore
 */

import { createRequire } from "module";
import { IdempotencyKeyExistsError } from "@idempot/core";

const require = createRequire(import.meta.url);

const SETUP_TIMEOUT_MS = 5000;
// A stalled attempt keeps its place in the pool, so it must end before the
// setup does.
const CONNECT_TIMEOUT_MS = 4000;
const INDEXED_COLUMNS = ["fingerprint", "expires_at"];

const ER_NO_SUCH_TABLE = 1146;
// ER_LOCK_WAIT_TIMEOUT and ER_LOCK_DEADLOCK
const LOCK_ERRORS = [1205, 1213];

/**
 * Probe whether a user-supplied mysql2 pool was created with
 * multipleStatements enabled. mysql2 exposes its connection options at
 * pool.config.connectionConfig on the callback Pool and at
 * pool.pool.config.connectionConfig on the promise wrapper. Anything else
 * (other drivers, fakes, plain connections) is treated as not supporting
 * multiple statements and keeps the two-query lookup.
 *
 * @private
 * @param {any} pool
 * @returns {boolean}
 */
function poolSupportsMultipleStatements(pool) {
  const raw = pool?.pool ?? pool;
  return raw?.config?.connectionConfig?.multipleStatements === true;
}

/**
 * @typedef {Object} MysqlIdempotencyStoreOwnOptions
 * @property {string} [connectionString] - MySQL connection string
 * @property {string} [host] - MySQL host
 * @property {number} [port] - MySQL port
 * @property {string} [user] - MySQL user
 * @property {string} [password] - MySQL password
 * @property {string} [database] - MySQL database
 * @property {string} [tableName] - MySQL table name (default: "idempotency_records")
 * @property {import("mysql2/promise").PoolOptions} [connection] - Additional pool options.
 *   Top-level options take precedence.
 * @property {import("mysql2/promise").Pool} [pool] - A mysql2 pool to use instead of an own pool.
 *   It must have getConnection(), so a single connection does not work.
 */

/**
 * @typedef {MysqlIdempotencyStoreOwnOptions & import("mysql2/promise").PoolOptions} MysqlIdempotencyStoreOptions
 */

/**
 * @implements {IdempotencyStore}
 */
export class MysqlIdempotencyStore {
  /**
   * @type {import("mysql2/promise").Pool}
   */
  pool;

  /**
   * @type {string}
   */
  tableName;

  /**
   * Whether the pool supports multiple statements in one query. Only
   * guaranteed for pools created by this store.
   * @type {boolean}
   */
  multipleStatements;

  /** @type {Promise<void> | undefined} */
  #setup;

  /** @type {((error: Error) => void) | undefined} */
  #endSetup;

  /** @type {string | undefined} */
  #loggedCause;

  #closed = false;

  /**
   * @param {MysqlIdempotencyStoreOptions} [options]
   */
  constructor(options = {}) {
    const {
      tableName = "idempotency_records",
      pool,
      connectionString,
      connection,
      ...poolOptions
    } = options;
    this.tableName = tableName;
    if (pool) {
      this.pool = pool;
      this.multipleStatements = poolSupportsMultipleStatements(pool);
    } else /* c8 ignore start */ {
      const mysql = require("mysql2/promise");
      const merged = {
        ...connection,
        // An unset top-level option must not hide the value in connection.
        ...Object.fromEntries(
          Object.entries({ uri: connectionString, ...poolOptions }).filter(
            ([, value]) => value !== undefined
          )
        )
      };
      // mysql2 prefers an option to the value in the connection string.
      if (
        !merged.uri ||
        !new URL(merged.uri).searchParams.has("connectTimeout")
      )
        merged.connectTimeout ??= CONNECT_TIMEOUT_MS;
      this.pool = mysql.createPool({
        ...merged,
        // The store owns this pool and all its queries bind values as
        // placeholders, so batching the lookup into one round trip is safe.
        multipleStatements: true
      });
      this.multipleStatements = true;
      /* c8 ignore stop */
    } /* c8 ignore next */
  }

  /**
   * Close the database connection
   * @returns {Promise<void>}
   */
  async close() {
    this.#closed = true;
    // pool.end() never resolves if it runs before the stalled connection of a
    // setup is destroyed.
    this.#endSetup?.(new Error("The idempotency store is closed"));
    await this.pool.end();
  }

  /**
   * Wait until the table exists. All operations share one setup. After a
   * failure, the next operation starts a new one.
   * @returns {Promise<void>}
   */
  #ready() {
    this.#setup ??= this.#runSetup().catch((error) => {
      this.#setup = undefined;
      this.#logFailure(error);
      throw error;
    });
    return this.#setup;
  }

  /**
   * Run the setup on its own connection and always destroy that connection: a
   * stalled query keeps it busy, and the setup changes a session setting.
   * @returns {Promise<void>}
   */
  #runSetup() {
    return new Promise((resolve, reject) => {
      /** @type {import("mysql2/promise").PoolConnection | undefined} */
      let connection;
      /** @type {Error | undefined} */
      let lockError;
      let ended = false;

      /** @param {Error} [error] */
      const end = (error) => {
        if (ended) return;
        ended = true;
        clearTimeout(timer);
        connection?.destroy();
        // destroy() waits for the server to close its side, and a frozen
        // server never does.
        /** @type {any} */ (connection)?.connection?.stream?.destroy();
        if (error) reject(error);
        else resolve();
      };
      const timer = setTimeout(() => {
        const message = `The setup of the idempotency store did not finish in ${SETUP_TIMEOUT_MS} ms`;
        end(new Error(message, { cause: lockError }));
      }, SETUP_TIMEOUT_MS);
      this.#endSetup = end;

      const run = async () => {
        const acquired = await this.pool.getConnection();
        if (ended) {
          acquired.release();
          return;
        }
        connection = acquired;
        // Without this limit, a blocked statement stays on the server after
        // the connection closes.
        await connection.query("SET SESSION lock_wait_timeout = 1");
        while (!ended) {
          try {
            await this.#prepareTable(connection);
            return;
          } catch (error) {
            // Usually another instance creates the table now.
            if (!LOCK_ERRORS.includes(error?.errno)) throw error;
            lockError = error;
          }
        }
      };
      run().then(() => end(), end);
    });
  }

  /**
   * @param {import("mysql2/promise").PoolConnection} connection
   * @returns {Promise<void>}
   */
  async #prepareTable(connection) {
    /** @type {any[]} */
    let rows;
    try {
      [rows] = /** @type {any} */ (
        await connection.query(`SHOW INDEX FROM \`${this.tableName}\``)
      );
    } catch (error) {
      if (error?.errno !== ER_NO_SUCH_TABLE) throw error;
      await connection.query(`
        CREATE TABLE IF NOT EXISTS \`${this.tableName}\` (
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
        !rows.some(
          (row) => row.Column_name === column && row.Seq_in_index === 1
        )
    );
    // CREATE INDEX can block the table for all instances, so an administrator
    // must choose the time.
    if (missing.length > 0 && !this.#closed) {
      console.error(
        `The idempotency store is slower, because the table ${this.tableName} has no index on: ${missing.join(", ")}`
      );
    }
  }

  /**
   * Log a failed setup, but not the same cause again and again.
   * @param {any} error
   */
  #logFailure(error) {
    // Some connection errors have an empty message.
    const cause = [error.code, error.message, error.cause?.code].join();
    if (this.#closed || cause === this.#loggedCause) return;
    this.#loggedCause = cause;
    console.error("Failed to set up the idempotency table:", error);
  }

  /**
   * Parse a database row into an IdempotencyRecord
   * @private
   * @param {any} row
   * @returns {IdempotencyRecord | null}
   */
  parseRecord(row) {
    if (!row) return null;

    // mysql2 returns a JSON column as an object.
    const headers = row.response_headers || "{}";
    return {
      key: row.key,
      fingerprint: row.fingerprint,
      status: row.status,
      response: row.response_status
        ? {
            status: row.response_status,
            headers:
              typeof headers === "string" ? JSON.parse(headers) : headers,
            body: row.response_body
          }
        : undefined,
      expiresAt: row.expires_at
    };
  }

  /**
   * Look up an idempotency record
   * @param {string} key
   * @param {string} fingerprint
   * @returns {Promise<{byKey: IdempotencyRecord | null, byFingerprint: IdempotencyRecord | null}>}
   */
  async lookup(key, fingerprint) {
    await this.#ready();
    const now = Date.now();
    /** @type {any[]} */
    let rows;
    if (this.multipleStatements) {
      // Store-owned pool: cleanup and lookup in a single round trip.
      const [results] = await this.pool.query(
        `DELETE FROM \`${this.tableName}\` WHERE expires_at <= ? LIMIT 10; SELECT * FROM \`${this.tableName}\` WHERE (\`key\` = ? AND expires_at > ?) OR (fingerprint = ? AND expires_at > ?)`,
        [now, key, now, fingerprint, now]
      );
      rows = results[1];
    } else {
      await this.pool.query(
        `DELETE FROM \`${this.tableName}\` WHERE expires_at <= ? LIMIT 10`,
        [now]
      );

      // One round trip instead of two: match on key OR fingerprint, then
      // disambiguate by value. `key` is the primary key so at most one row
      // can match it; the fingerprint index is not unique (transient
      // concurrent 'processing' rows can share a fingerprint), and any
      // matching row leads to the same replay or conflict decision. The
      // expiry guard sits inside each OR arm: the purge above only
      // reclaims up to 10 rows, so expired records must never surface
      // from this SELECT.
      const result = await this.pool.query(
        `SELECT * FROM \`${this.tableName}\` WHERE (\`key\` = ? AND expires_at > ?) OR (fingerprint = ? AND expires_at > ?)`,
        [key, now, fingerprint, now]
      );
      rows = result[0];
    }

    /** @type {IdempotencyRecord | null} */
    let byKey = null;
    /** @type {IdempotencyRecord | null} */
    let byFingerprint = null;
    for (const row of /** @type {any[]} */ (rows)) {
      // Rows matching both predicates (the common repeat-hit case) are
      // parsed once and shared between byKey and byFingerprint.
      if (!byKey && row.key === key) {
        byKey = this.parseRecord(row);
      }
      if (!byFingerprint && row.fingerprint === fingerprint) {
        byFingerprint =
          row.key === key && byKey ? byKey : this.parseRecord(row);
      }
    }

    return { byKey, byFingerprint };
  }

  /**
   * Start processing a request
   * @param {string} key
   * @param {string} fingerprint
   * @param {number} ttlMs
   * @returns {Promise<void>}
   */
  async startProcessing(key, fingerprint, ttlMs) {
    await this.#ready();
    const now = Date.now();

    // Reclaim an expired row unconditionally, so a same-key retry after
    // expiry succeeds even when the purge batch has not reached the row
    // yet. The expiry predicate matches the lookup guard exactly, so every
    // row lookup hides is reclaimable.
    /** @type {any} */
    const reclaimed = await this.pool.query(
      `UPDATE \`${this.tableName}\` SET fingerprint = ?, status = 'processing', expires_at = ?, response_status = NULL, response_headers = NULL, response_body = NULL WHERE \`key\` = ? AND expires_at <= ?`,
      [fingerprint, now + ttlMs, key, now]
    );
    if (reclaimed[0].affectedRows > 0) {
      return;
    }

    try {
      await this.pool.query(
        `INSERT INTO \`${this.tableName}\` (\`key\`, fingerprint, status, expires_at) VALUES (?, ?, 'processing', ?)`,
        [key, fingerprint, now + ttlMs]
      );
    } catch (error) {
      const isDuplicate =
        error?.code === "ER_DUP_ENTRY" ||
        (typeof error?.message === "string" &&
          error.message.includes("Duplicate entry"));
      if (isDuplicate) {
        throw new IdempotencyKeyExistsError(
          `Idempotency key already exists: ${key}`,
          { cause: error }
        );
      }
      throw error;
    }
  }

  /**
   * Mark a request as complete
   * @param {string} key
   * @param {{status: number, headers: Record<string, string>, body: string}} response
   * @returns {Promise<void>}
   */
  async complete(key, response) {
    await this.#ready();
    /** @type {any} */
    const result = await this.pool.query(
      `UPDATE \`${this.tableName}\` SET status = 'complete', response_status = ?, response_headers = ?, response_body = ? WHERE \`key\` = ?`,
      [response.status, JSON.stringify(response.headers), response.body, key]
    );

    if (result[0]?.affectedRows === 0) {
      throw new Error(`No record found for key: ${key}`);
    }
  }
}
