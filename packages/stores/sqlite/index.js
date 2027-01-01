/**
 * @typedef {import("@idempot/core").IdempotencyClaimLostError} IdempotencyClaimLostError
 * @typedef {import("@idempot/core").IdempotencyRecord} IdempotencyRecord
 * @typedef {import("@idempot/core").IdempotencyStore} IdempotencyStore
 * @typedef {import("@idempot/core").LookupResult} LookupResult
 * @typedef {import("@idempot/core").StoredResponse} StoredResponse
 */

import Database from "better-sqlite3";
import {
  claimLostError,
  createClaim,
  missingRecordError
} from "@idempot/core/store-claim";
import { SQLITE_SCHEMA, toClaimError, toRecord } from "@idempot/core/sql-store";

// better-sqlite3 is synchronous, so the wait for a lock blocks the event loop,
// and the waits of concurrent operations add up. With this value, the three
// attempts of a single lookup and the delays between them take approximately the
// default store timeout of the middlewares (500 ms).
const BUSY_TIMEOUT_MS = 100;

// If a response is not saved, a later retry of the client runs the handler
// again. So complete() tries for as long as the default of the driver waits.
const SAVE_RETRY_LIMIT_MS = 5000;
const SAVE_RETRY_DELAY_MS = 50;

/**
 * @implements {IdempotencyStore}
 */
export class SqliteIdempotencyStore {
  /**
   * @type {Database.Database}
   */
  db;

  /**
   * The responses that `complete` tries to save now.
   * @type {Set<Promise<unknown>>}
   */
  #pendingSaves = new Set();

  /**
   * @param {{path?: string}} [options]
   */
  constructor(options) {
    const dbPath = options?.path ?? "./idempotency.db";
    this.db = new Database(dbPath);
    this.initSchema();
    // Set this after the schema. Until then, the default of the driver (5 s)
    // applies, so that a store can start while another process creates the table.
    this.db.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`);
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
    // Without pending saves, close at once: an application can call this method
    // and then stop the process without a wait.
    // A new save can start during the wait.
    while (this.#pendingSaves.size > 0) {
      await Promise.allSettled(this.#pendingSaves);
    }
    this.db.close();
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
    const expiresAt = claimed ? Date.now() + claimed.ttlMs : null;
    const save = this.#retryWhileLocked(() =>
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
        .run(
          response.status,
          JSON.stringify(response.headers),
          response.body,
          expiresAt,
          key,
          claimed?.claim.expiresAt ?? null
        )
    );
    this.#pendingSaves.add(save);
    const result = await save.finally(() => this.#pendingSaves.delete(save));

    if (result.changes === 0) {
      throw claimed ? claimLostError(key) : missingRecordError(key);
    }
  }

  /**
   * Run a statement, and run it again while another connection holds the write
   * lock. The attempts do not block the event loop to wait for the lock.
   * @template T
   * @param {() => T} run - must be one statement outside a transaction, which
   *   writes nothing if it fails with `SQLITE_BUSY`
   * @returns {Promise<T>}
   */
  async #retryWhileLocked(run) {
    const deadline = Date.now() + SAVE_RETRY_LIMIT_MS;
    for (;;) {
      try {
        return this.#withoutLockWait(run);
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
