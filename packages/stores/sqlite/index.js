/**
 * @typedef {import("@idempot/core").IdempotencyClaimLostError} IdempotencyClaimLostError
 * @typedef {import("@idempot/core").IdempotencyRecord} IdempotencyRecord
 * @typedef {import("@idempot/core").IdempotencyStore} IdempotencyStore
 * @typedef {import("@idempot/core").LookupResult} LookupResult
 * @typedef {import("@idempot/core").StoredResponse} StoredResponse
 */

import Database from "better-sqlite3";
import {
  completionError,
  completionTimes,
  createClaim
} from "@idempot/core/store-claim";
import {
  SQLITE_BUSY_TIMEOUT_MS,
  SQLITE_SCHEMA,
  SqliteSaves,
  toClaimError,
  toRecord,
  toResponseValues
} from "@idempot/core/sql-store";

/**
 * @implements {IdempotencyStore}
 */
export class SqliteIdempotencyStore {
  /**
   * @type {Database.Database}
   */
  db;

  #saves = new SqliteSaves();

  /**
   * @param {{path?: string}} [options]
   */
  constructor(options) {
    const dbPath = options?.path ?? "./idempotency.db";
    this.db = new Database(dbPath);
    this.initSchema();
    // Set this after the schema. Until then, the default of the driver (5 s)
    // applies, so that a store can start while another process creates the table.
    this.db.pragma(`busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`);
  }

  /**
   * Initialize database schema with tables and indexes
   * @private
   * @returns {void}
   */
  initSchema() {
    this.db.exec(SQLITE_SCHEMA);
  }

  /**
   * Close the database connection. If `complete` waits for a lock, this method
   * first waits until the response is saved or lost.
   * @returns {Promise<void>}
   */
  async close() {
    await this.#saves.finish(() => this.db.close());
  }

  /**
   * Look up an idempotency record by key and fingerprint
   * @param {string} key - The request key
   * @param {string} fingerprint - The request fingerprint
   * @returns {Promise<LookupResult>}
   */
  async lookup(key, fingerprint) {
    const now = Date.now();

    // Delete up to 10 expired records
    this.db
      .prepare("DELETE FROM idempotency_records WHERE expires_at <= ? LIMIT 10")
      .run(now);

    // The expiry guard on each SELECT keeps expired records invisible even
    // when more rows are expired than the purge batch of 10.
    const byKeyRow = this.db
      .prepare(
        "SELECT * FROM idempotency_records WHERE key = ? AND expires_at > ?"
      )
      .get(key, now);

    const byFingerprintRow = this.db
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
   * Start processing a request
   * @param {string} key - The request key
   * @param {string} fingerprint - The request fingerprint
   * @param {number} ttlMs - Time to live in milliseconds
   * @param {{lockTtlMs: number}} [lock] - Time that the claim holds the key, in place of `ttlMs`
   * @returns {Promise<{expiresAt: number}>} The claim, to give to `complete`
   */
  async startProcessing(key, fingerprint, ttlMs, lock) {
    const now = Date.now();
    const claim = createClaim(now, ttlMs, lock);

    // Reclaim an expired row unconditionally, so a same-key retry after
    // expiry succeeds even when the purge batch has not reached the row
    // yet. The expiry predicate matches the lookup guard exactly, so every
    // row lookup hides is reclaimable.
    const reclaimed = this.db
      .prepare(
        `
      UPDATE idempotency_records
      SET fingerprint = ?, status = 'processing', expires_at = ?,
          response_status = NULL, response_headers = NULL, response_body = NULL
      WHERE key = ? AND expires_at <= ?
    `
      )
      .run(fingerprint, claim.expiresAt, key, now);
    if (reclaimed.changes > 0) {
      return claim;
    }

    try {
      this.db
        .prepare(
          `
      INSERT INTO idempotency_records
      (key, fingerprint, status, expires_at)
      VALUES (?, ?, 'processing', ?)
    `
        )
        .run(key, fingerprint, claim.expiresAt);
    } catch (error) {
      throw toClaimError(error, key);
    }
    return claim;
  }

  /**
   * Mark a request as complete with its response
   * @param {string} key - The request key
   * @param {StoredResponse} response - The response object
   * @param {{claim: any, ttlMs: number}} [claimed] - The claim, and the time to live of the response
   * @returns {Promise<void>}
   * @throws {IdempotencyClaimLostError} If the request no longer holds its claim
   * @throws {Error} If no claim is given and no record found for key
   */
  async complete(key, response, claimed) {
    const { expiresAt, claimedAt } = completionTimes(Date.now(), claimed);
    const result = await this.#saves.run(() =>
      this.#withoutLockWait(() =>
        this.db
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
          .run(...toResponseValues(response), expiresAt, key, claimedAt)
      )
    );

    if (result.changes === 0) {
      throw completionError(key, claimed);
    }
  }

  /**
   * @template T
   * @param {() => T} run
   * @returns {T}
   */
  #withoutLockWait(run) {
    // The application can set its own limit, so restore the current one.
    const timeout = this.db.pragma("busy_timeout", { simple: true });
    this.db.pragma("busy_timeout = 0");
    try {
      return run();
    } finally {
      this.db.pragma(`busy_timeout = ${timeout}`);
    }
  }
}
