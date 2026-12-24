// This file provides shared JSDoc type definitions used across store implementations

/**
 * @typedef {{status: number, headers: Record<string, string>, body: string}} StoredResponse
 */

/**
 * @typedef {Object} IdempotencyRecord
 * @property {string} key
 * @property {string} fingerprint
 * @property {"processing" | "complete"} status
 * @property {StoredResponse} [response]
 * @property {number} expiresAt - Unix time in milliseconds
 */

/**
 * @typedef {{byKey: IdempotencyRecord | null, byFingerprint: IdempotencyRecord | null}} LookupResult
 */

/**
 * Find the record of a key, and a record with the same fingerprint.
 *
 * - It does not return a record that expired. A store can round the time to
 *   live up to the next second.
 * - It rejects if it cannot read a record. A failed read must not look like a
 *   key without a record.
 *
 * @callback Lookup
 * @param {string} key
 * @param {string} fingerprint
 * @returns {Promise<LookupResult>}
 */

/**
 * Claim a key. A key is free if it has no record, or if its record expired.
 *
 * - If many callers claim a free key at the same time, exactly one succeeds.
 * - All other claims reject with `IdempotencyKeyExistsError` and change
 *   nothing.
 *
 * @callback StartProcessing
 * @param {string} key
 * @param {string} fingerprint
 * @param {number} ttlMs
 * @returns {Promise<void>}
 */

/**
 * Save the response of a claimed key. The body is always text without NUL
 * characters: a header in the record has its encoding, `utf8` or `base64`.
 *
 * - It rejects if the key has no record.
 * - A second call with the same response succeeds.
 * - If the record expired, the call can succeed or reject. `lookup` does not
 *   return the response in either case.
 * - It does not make sure that the caller still owns the claim. If another
 *   caller claimed the key after the record expired, a late call can replace
 *   the response of that caller.
 *
 * @callback Complete
 * @param {string} key
 * @param {StoredResponse} response
 * @returns {Promise<void>}
 */

/**
 * The rules for a store. The shared tests in
 * `packages/core/tests/store-adapter-suite.js` check them.
 *
 * @typedef {Object} IdempotencyStore
 * @property {Lookup} lookup
 * @property {StartProcessing} startProcessing
 * @property {Complete} complete
 * @property {() => Promise<void>} close
 */

export {};
