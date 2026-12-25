/**
 * @typedef {import("@idempot/core").IdempotencyRecord} IdempotencyRecord
 * @typedef {import("@idempot/core").IdempotencyStore} IdempotencyStore
 * @typedef {import("@idempot/core").LookupResult} LookupResult
 * @typedef {import("@idempot/core").StoredResponse} StoredResponse
 */

import Database from "better-sqlite3";
import { IdempotencyKeyExistsError } from "@idempot/core";
import {
  SQLITE_SCHEMA,
  isDuplicateKeyError,
  toRecord
} from "@idempot/core/sql-store";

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
   * @returns {Promise<void>}
   */
  async startProcessing(key, fingerprint, ttlMs) {
    const now = Date.now();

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
      .run(fingerprint, now + ttlMs, key, now);
    if (reclaimed.changes > 0) {
      return;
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
        .run(key, fingerprint, now + ttlMs);
    } catch (error) {
      if (isDuplicateKeyError(error)) {
        throw new IdempotencyKeyExistsError(
          `Idempotency key already exists: ${key}`,
          { cause: error }
        );
      }
      throw error;
    }
  }

  /**
   * Mark a request as complete with its response
   * @param {string} key - The request key
   * @param {StoredResponse} response - The response object
   * @returns {Promise<void>}
   * @throws {Error} If no record found for key
   */
  async complete(key, response) {
    const result = this.db
      .prepare(
        `
      UPDATE idempotency_records
      SET status = 'complete',
          response_status = ?,
          response_headers = ?,
          response_body = ?
      WHERE key = ?
    `
      )
      .run(
        response.status,
        JSON.stringify(response.headers),
        response.body,
        key
      );

    if (result.changes === 0) {
      throw new Error(`No record found for key: ${key}`);
    }
  }
}
