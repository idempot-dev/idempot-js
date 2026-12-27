/**
 * @typedef {import("@idempot/core").IdempotencyRecord} IdempotencyRecord
 * @typedef {import("@idempot/core").IdempotencyStore} IdempotencyStore
 * @typedef {import("@idempot/core").LookupResult} LookupResult
 * @typedef {import("@idempot/core").StoredResponse} StoredResponse
 */

import Database from "better-sqlite3";
import { IdempotencyClaimLostError } from "@idempot/core";
import { SQLITE_SCHEMA, toClaimError, toRecord } from "@idempot/core/sql-store";

/**
 * @implements {IdempotencyStore}
 */
export class SqliteIdempotencyStore {
  /**
   * @type {Database.Database}
   */
  db;

  /**
   * @param {{path?: string}} [options]
   */
  constructor(options) {
    const dbPath = options?.path ?? "./idempotency.db";
    this.db = new Database(dbPath);
    this.initSchema();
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
   * Close the database connection
   * @returns {Promise<void>}
   */
  async close() {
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
    // Each claim of a key has a later time than the claim before it, so the
    // time identifies the claim.
    const claim = { expiresAt: now + (lock?.lockTtlMs ?? ttlMs) };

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
    const result = this.db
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
      );

    if (result.changes === 0) {
      throw claimed
        ? new IdempotencyClaimLostError(`Claim lost for key: ${key}`)
        : new Error(`No record found for key: ${key}`);
    }
  }
}
