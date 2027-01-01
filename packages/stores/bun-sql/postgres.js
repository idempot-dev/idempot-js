import {
  createPostgresIndexes,
  createPostgresTableSql,
  toRecord
} from "@idempot/core/sql-store";

/**
 * @typedef {import("bun").SQL} SQL
 * @typedef {import("bun").ReservedSQL} ReservedSQL
 * @typedef {import("@idempot/core").LookupResult} LookupResult
 * @typedef {import("@idempot/core").StoredResponse} StoredResponse
 */

/**
 * Runs work on a separate connection, and closes that connection.
 * @typedef {<T>(work: (connection: ReservedSQL, retryLocked: Function) => Promise<T>) => Promise<T>} OnConnection
 */

// The setup tries again after a lock error, so an attempt can be short.
const TABLE_LOCK_TIMEOUT_MS = 100;

/**
 * Limit the wait of a statement for a lock. Without a limit, a blocked
 * statement stays on the server after its connection closes.
 * @param {string} statement
 * @param {number} lockTimeoutMs
 * @returns {string}
 */
function withLockLimit(statement, lockTimeoutMs) {
  return `SET LOCAL lock_timeout = '${lockTimeoutMs}ms'; ${statement}`;
}

/**
 * @param {any} result - of a write
 * @returns {number} the number of rows
 */
function writtenRows(result) {
  // Bun 1.3 does not set affectedRows on PostgreSQL.
  return Number(result.count);
}

/**
 * Create the table if it does not exist, and start the creation of the missing
 * indexes.
 * @param {OnConnection} onConnection
 * @param {() => boolean} isClosed - whether the store is closed
 * @returns {Promise<void>} does not wait for the indexes
 */
async function prepareTable(onConnection, isClosed) {
  const existing = await onConnection((connection, retryLocked) =>
    retryLocked(async () => {
      // The CREATE statements need more privileges, and CREATE INDEX locks the
      // table, also when the index exists.
      const indexes = await findIndexes(connection);
      // The primary key is also an index, so no index means no table.
      if (indexes.length === 0) {
        await createTable(connection);
      }
      return indexes;
    })
  );

  // Each index has its own connection with its own limit. This never rejects.
  void createPostgresIndexes(existing, {
    table: "idempotency_records",
    create: (statement, lockTimeoutMs) =>
      onConnection((connection) =>
        connection.unsafe(withLockLimit(statement, lockTimeoutMs))
      ),
    findIndexes: () => onConnection(findIndexes),
    isClosed
  });
}

/**
 * @param {ReservedSQL} connection
 * @returns {Promise<string[]>} the names of the indexes of the table in the
 *   schema where CREATE TABLE puts it
 */
async function findIndexes(connection) {
  const rows = await connection.unsafe(
    `SELECT indexname AS name
       FROM pg_indexes
       WHERE schemaname = current_schema()
         AND tablename = 'idempotency_records'`
  );
  return rows.map(({ name }) => name);
}

/**
 * @param {ReservedSQL} connection
 * @returns {Promise<void>}
 */
async function createTable(connection) {
  try {
    await connection.unsafe(
      withLockLimit(
        createPostgresTableSql("idempotency_records"),
        TABLE_LOCK_TIMEOUT_MS
      )
    );
  } catch (error) {
    // The table can exist here: another instance created it at the same
    // time, or the user can use the table but not create it.
    const tables = await connection
      .unsafe(
        `SELECT 1 FROM information_schema.tables
           WHERE table_schema = current_schema()
             AND table_name = 'idempotency_records'`
      )
      .catch(() => []);
    if (tables.length === 0) {
      throw error;
    }
  }
}

/**
 * Purge some expired records, then find the records of a request.
 * @param {SQL} db
 * @param {string} key
 * @param {string} fingerprint
 * @param {number} now
 * @returns {Promise<LookupResult>} without expired records
 */
async function lookup(db, key, fingerprint, now) {
  // PostgreSQL doesn't support LIMIT in DELETE, use subquery. Without the
  // ORDER BY, PostgreSQL can read the whole table in each lookup after a
  // purge of many records, until it updates the statistics of the table.
  // Without "+ 0", it can read all expired records for the same reason.
  // SKIP LOCKED prevents a deadlock between two purges. ARRAY makes the subquery
  // run only once: each run locks, and thus deletes, 10 more records.
  await db.unsafe(
    "DELETE FROM idempotency_records WHERE key = ANY(ARRAY(SELECT key FROM idempotency_records WHERE expires_at <= $1 ORDER BY expires_at LIMIT 10 FOR UPDATE SKIP LOCKED)) AND expires_at + 0 <= $1",
    [now]
  );

  // The expiry guard on each SELECT keeps expired records invisible
  // even when more rows are expired than the purge batch of 10.
  const [byKeyRows, byFingerprintRows] = await Promise.all([
    db.unsafe(
      'SELECT * FROM idempotency_records WHERE "key" = $1 AND expires_at > $2',
      [key, now]
    ),
    db`SELECT * FROM idempotency_records WHERE fingerprint = ${fingerprint} AND expires_at > ${now}`
  ]);

  return {
    byKey: toRecord(byKeyRows[0]),
    byFingerprint: toRecord(byFingerprintRows[0])
  };
}

/**
 * Claim a key that has no record, or only an expired record.
 * @param {SQL} db
 * @param {string} key
 * @param {string} fingerprint
 * @param {number} expiresAt - the expiry time of the claim
 * @param {number} now
 * @returns {Promise<void>}
 * @throws {Error} the error of the driver, also if the key has a record
 */
async function claim(db, key, fingerprint, expiresAt, now) {
  const reclaimed = await db.unsafe(
    `UPDATE idempotency_records SET fingerprint = $2, status = 'processing', expires_at = $3, response_status = NULL, response_headers = NULL, response_body = NULL WHERE "key" = $1 AND expires_at <= $4`,
    [key, fingerprint, expiresAt, now]
  );
  if (writtenRows(reclaimed) > 0) {
    return;
  }

  await db.unsafe(
    `INSERT INTO idempotency_records ("key", fingerprint, status, expires_at) VALUES ($1, $2, 'processing', $3)`,
    [key, fingerprint, expiresAt]
  );
}

/**
 * @param {SQL} db
 * @param {string} key
 * @param {StoredResponse} response
 * @param {{expiresAt: number | null, claimedAt: number | null}} times - the new expiry time, and the
 *   expiry time that the record must have. With `null`, the record keeps its time and can have any.
 * @returns {Promise<boolean>} whether the record exists and has the response
 */
async function saveResponse(db, key, response, { expiresAt, claimedAt }) {
  const result = await db.unsafe(
    `UPDATE idempotency_records SET status = 'complete', response_status = $1, response_headers = $2, response_body = $3, expires_at = COALESCE($4, expires_at) WHERE "key" = $5 AND expires_at = COALESCE($6, expires_at)`,
    [
      response.status,
      JSON.stringify(response.headers),
      response.body,
      expiresAt,
      key,
      claimedAt
    ]
  );
  return writtenRows(result) > 0;
}

export const postgres = { prepareTable, lookup, claim, saveResponse };
