/**
 * The table of the SQL stores: how each database defines it, and how a row
 * becomes a record. This module is internal: only the stores of idempot-js use
 * it, and it can change in each release. It must not import a database driver.
 *
 * @typedef {import("./store/interface.js").IdempotencyRecord} IdempotencyRecord
 */

// lookup() reads by fingerprint, and the purge reads by expires_at.
const INDEXED_COLUMNS = ["fingerprint", "expires_at"];

const ER_NO_SUCH_TABLE = 1146;

/** ER_LOCK_WAIT_TIMEOUT and ER_LOCK_DEADLOCK, the lock errors in `errno` */
export const MYSQL_LOCK_ERRORS = [1205, 1213];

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
export function isDuplicateKeyError(error) {
  const message = String(error?.message);
  return (
    DUPLICATE_KEY_CODES.includes(error?.code) ||
    DUPLICATE_KEY_CODES.includes(error?.errno) ||
    DUPLICATE_KEY_MESSAGES.some((text) => message.includes(text))
  );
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
 * Find the records of a lookup in the rows that match the key or the
 * fingerprint.
 * @param {any[]} rows
 * @param {string} key
 * @param {string} fingerprint
 * @returns {{byKey: IdempotencyRecord | null, byFingerprint: IdempotencyRecord | null}}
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
export function missingPostgresIndexes(existing) {
  return INDEXED_COLUMNS.map((column) => ({
    name: `idx_${column}`,
    column
  })).filter(({ name }) => !existing.includes(name));
}
