import { toRecord } from "@idempot/core/sql-store";

/**
 * @typedef {import("bun:sqlite").Database} Database
 * @typedef {import("@idempot/core").LookupResult} LookupResult
 * @typedef {import("@idempot/core").StoredResponse} StoredResponse
 */

/**
 * Purge some expired records, then find the records of a request.
 * @param {Database} db
 * @param {string} key
 * @param {string} fingerprint
 * @param {number} now
 * @returns {LookupResult} without expired records
 */
function lookup(db, key, fingerprint, now) {
  db.prepare(
    "DELETE FROM idempotency_records WHERE expires_at <= ? LIMIT 10"
  ).run(now);

  // The expiry guard on each SELECT keeps expired records invisible
  // even when more rows are expired than the purge batch of 10.
  const byKeyRow = db
    .prepare(
      "SELECT * FROM idempotency_records WHERE key = ? AND expires_at > ?"
    )
    .get(key, now);

  const byFingerprintRow = db
    .prepare(
      "SELECT * FROM idempotency_records WHERE fingerprint = ? AND expires_at > ?"
    )
    .get(fingerprint, now);

  return {
    byKey: toRecord(byKeyRow),
    byFingerprint: toRecord(byFingerprintRow)
  };
}

/**
 * Claim a key that has no record, or only an expired record. This function is
 * synchronous, so no other operation of the process runs between its statements.
 * @param {Database} db
 * @param {string} key
 * @param {string} fingerprint
 * @param {number} expiresAt - the expiry time of the claim
 * @param {number} now
 * @returns {void}
 * @throws {Error} the error of the driver, also if the key has a record
 */
function claim(db, key, fingerprint, expiresAt, now) {
  const reclaimed = db
    .prepare(
      `
        UPDATE idempotency_records
        SET fingerprint = ?, status = 'processing', expires_at = ?,
            response_status = NULL, response_headers = NULL, response_body = NULL
        WHERE key = ? AND expires_at <= ?
      `
    )
    .run(fingerprint, expiresAt, key, now);
  if (reclaimed.changes > 0) {
    return;
  }

  db.prepare(
    `
        INSERT INTO idempotency_records
        (key, fingerprint, status, expires_at)
        VALUES (?, ?, 'processing', ?)
      `
  ).run(key, fingerprint, expiresAt);
}

// If a response is not saved, a later retry of the client runs the handler again.
const SAVE_RETRY_LIMIT_MS = 5000;
const SAVE_RETRY_DELAY_MS = 50;

/**
 * Run a statement, and run it again while another connection holds the write
 * lock. The attempts do not block the event loop to wait for the lock.
 * @template T
 * @param {Database} db
 * @param {() => T} run - must be one statement outside a transaction, which
 *   writes nothing if it fails with `SQLITE_BUSY`
 * @returns {Promise<T>}
 */
async function retryWhileLocked(db, run) {
  const deadline = Date.now() + SAVE_RETRY_LIMIT_MS;
  for (;;) {
    try {
      return withoutLockWait(db, run);
    } catch (error) {
      if (error.code !== "SQLITE_BUSY" || Date.now() >= deadline) {
        throw error;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, SAVE_RETRY_DELAY_MS));
  }
}

/**
 * @template T
 * @param {Database} db
 * @param {() => T} run
 * @returns {T}
 */
function withoutLockWait(db, run) {
  // The application can set its own limit, so restore the current one.
  const { timeout } = db.prepare("PRAGMA busy_timeout").get();
  db.run("PRAGMA busy_timeout = 0");
  try {
    return run();
  } finally {
    db.run(`PRAGMA busy_timeout = ${timeout}`);
  }
}

/**
 * Save a response. If another connection holds the write lock, try again for at
 * most 5 seconds.
 * @param {Database} db
 * @param {string} key
 * @param {StoredResponse} response
 * @param {{expiresAt: number | null, claimedAt: number | null}} times - the new expiry time, and the
 *   expiry time that the record must have. With `null`, the record keeps its time and can have any.
 * @returns {Promise<boolean>} whether the record exists and has the response
 */
async function saveResponse(db, key, response, { expiresAt, claimedAt }) {
  const result = await retryWhileLocked(db, () =>
    db
      .prepare(
        `
        UPDATE idempotency_records
        SET status = 'complete',
            response_status = ?,
            response_headers = ?,
            response_body = ?,
            expires_at = COALESCE(?, expires_at)
        WHERE key = ? AND expires_at = COALESCE(?, expires_at)
      `
      )
      .run(
        response.status,
        JSON.stringify(response.headers),
        response.body,
        expiresAt,
        key,
        claimedAt
      )
  );
  return result.changes > 0;
}

export const sqlite = { lookup, claim, saveResponse };
