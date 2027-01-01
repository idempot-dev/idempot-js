import {
  prepareMysqlTable,
  retryOnMysqlDeadlock,
  toRecord
} from "@idempot/core/sql-store";

/**
 * @typedef {import("bun").SQL} SQL
 * @typedef {import("@idempot/core").LookupResult} LookupResult
 * @typedef {import("@idempot/core").StoredResponse} StoredResponse
 */

/**
 * @param {any} result - of a write
 * @returns {number} the number of rows that changed
 */
function changedRows(result) {
  // Bun 1.3 does not set count on MySQL.
  return Number(result.affectedRows);
}

/**
 * Create the table if it does not exist.
 * @param {<T>(work: (connection: import("bun").ReservedSQL, retryLocked: Function) => Promise<T>) => Promise<T>} onConnection -
 *   runs the work on a separate connection, and closes that connection
 * @param {() => boolean} isClosed - whether the store is closed
 * @returns {Promise<void>}
 */
function prepareTable(onConnection, isClosed) {
  return onConnection((connection, retryLocked) =>
    retryLocked(() =>
      prepareMysqlTable((sql) => connection.unsafe(sql), {
        tableName: "idempotency_records",
        isClosed
      })
    )
  );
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
  await purge(db, now);

  // The expiry guard on each SELECT keeps expired records invisible
  // even when more rows are expired than the purge batch of 10.
  const [byKeyRows, byFingerprintRows] = await Promise.all([
    db.unsafe(
      "SELECT * FROM idempotency_records WHERE `key` = ? AND expires_at > ?",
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
 * Delete at most 10 expired records by primary key, except those that another
 * transaction holds. A delete by `expires_at` locks the index entry before the
 * row, and also the entry of the next record. It can then deadlock with
 * `saveResponse`, which locks the row first.
 * @param {SQL} db
 * @param {number} now
 * @returns {Promise<void>}
 */
async function purge(db, now) {
  // Parallel lookups must not all purge the same records, so each one takes
  // 10 at random.
  const expired = await db.unsafe(
    "SELECT `key` FROM (SELECT `key` FROM idempotency_records WHERE expires_at <= ? LIMIT 100) AS expired ORDER BY RAND() LIMIT 10",
    [now]
  );
  if (expired.length === 0) {
    return;
  }
  // A request can claim or complete a record after the read, so compare the
  // time again. Without FORCE INDEX, MySQL locks all records of a small table.
  // Without LIMIT, it merges the two reads if there is only one key, and then
  // waits. MySQL before 8.0.1 and MariaDB before 10.6 ignore SKIP LOCKED in
  // these comments and wait.
  await db.unsafe(
    `DELETE records FROM (SELECT \`key\` FROM idempotency_records FORCE INDEX (PRIMARY) WHERE \`key\` IN (${expired.map(() => "?").join(", ")}) AND expires_at <= ? LIMIT 10 FOR UPDATE /*!80001 SKIP LOCKED */ /*M!100600 SKIP LOCKED */) AS expired STRAIGHT_JOIN idempotency_records AS records FORCE INDEX (PRIMARY) ON records.\`key\` = expired.\`key\``,
    [...expired.map(({ key }) => key), now]
  );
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
  // Concurrent claims can deadlock, also if they have different keys.
  const reclaimed = await retryOnMysqlDeadlock(() =>
    db.unsafe(
      "UPDATE idempotency_records SET fingerprint = ?, status = 'processing', expires_at = ?, response_status = NULL, response_headers = NULL, response_body = NULL WHERE `key` = ? AND expires_at <= ?",
      [fingerprint, expiresAt, key, now]
    )
  );
  if (changedRows(reclaimed) > 0) {
    return;
  }

  await retryOnMysqlDeadlock(() =>
    db.unsafe(
      "INSERT INTO idempotency_records (`key`, fingerprint, status, expires_at) VALUES (?, ?, 'processing', ?)",
      [key, fingerprint, expiresAt]
    )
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
  // Other statements, such as the purge of an earlier version of the store, can
  // lock the index entry of a record before its row, and the update locks them
  // in the reverse order. MySQL then undoes one of the two statements.
  const result = await retryOnMysqlDeadlock(() =>
    db.unsafe(
      "UPDATE idempotency_records SET status = 'complete', response_status = ?, response_headers = ?, response_body = ?, expires_at = COALESCE(?, expires_at) WHERE `key` = ? AND expires_at = COALESCE(?, expires_at)",
      [
        response.status,
        JSON.stringify(response.headers),
        response.body,
        expiresAt,
        key,
        claimedAt
      ]
    )
  );
  if (changedRows(result) > 0) {
    return true;
  }
  // The record can already have this response and this expiry time.
  const rows = await db.unsafe(
    "SELECT 1 FROM idempotency_records WHERE `key` = ? AND status = 'complete' AND expires_at = COALESCE(?, expires_at)",
    [key, expiresAt]
  );
  return rows.length > 0;
}

export const mysql = { prepareTable, lookup, claim, saveResponse };
