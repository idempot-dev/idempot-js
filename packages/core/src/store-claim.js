/**
 * The rules for a claim that do not depend on the database. This module is
 * internal: only the stores of idempot-js use it, and it can change in each
 * release.
 */

import { IdempotencyClaimLostError } from "./errors.js";

/**
 * Make the claim of a key. Each claim of a key has a later time than the claim
 * before it, so the time identifies the claim.
 * @param {number} now - Unix time in milliseconds. Use the same value to find
 *   out if the record of an earlier claim expired.
 * @param {number} ttlMs
 * @param {{lockTtlMs: number}} [lock] - time that the claim holds the key, in
 *   place of `ttlMs`
 * @returns {{expiresAt: number}}
 */
export function createClaim(now, ttlMs, lock) {
  return { expiresAt: now + (lock?.lockTtlMs ?? ttlMs) };
}

/**
 * The error of complete() if the caller no longer holds its claim, or if the
 * record changed during the call.
 * @param {string} key
 * @returns {IdempotencyClaimLostError}
 */
export function claimLostError(key) {
  return new IdempotencyClaimLostError(`Claim lost for key: ${key}`);
}

/**
 * The error of complete() if the caller gave no claim and the key has no record.
 * @param {string} key
 * @returns {Error}
 */
export function missingRecordError(key) {
  return new Error(`No record found for key: ${key}`);
}
