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
 * - With `lockTtlMs`, the claim holds the key for that time, and the call
 *   returns the claim, which can be any value except `undefined`. The caller
 *   gives it to `complete` and does not read it.
 * - A store can ignore `lockTtlMs`. The claim then holds the key for `ttlMs`,
 *   and the call must return `undefined`.
 * - An object that wraps a store must pass all arguments of each call and
 *   return its result. If the claim is dropped, the response is available only
 *   for the time in `lockTtlMs`.
 *
 * @callback StartProcessing
 * @param {string} key
 * @param {string} fingerprint
 * @param {number} ttlMs
 * @param {{lockTtlMs: number}} [lock] - `lockTtlMs` is not more than `ttlMs`
 * @returns {Promise<unknown>} the claim, or `undefined`
 */

/**
 * Save the response of a claimed key. The body is always text without NUL
 * characters: a header in the record has its encoding, `utf8` or `base64`.
 *
 * With `claimed`, which the caller gives if `startProcessing` returned a claim:
 *
 * - The response is available for `ttlMs` from this call.
 * - If another caller claimed the key, or if the key has no record, the call
 *   changes nothing and rejects with `IdempotencyClaimLostError`. The check
 *   and the write are one atomic operation.
 * - If the time of the claim ended but no other caller claimed the key, the
 *   call can save the response or reject with `IdempotencyClaimLostError`.
 * - If a driver sends the same write again, the call succeeds.
 *
 * Without `claimed`:
 *
 * - The record keeps the expiry time of its claim.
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
 * @param {{claim: unknown, ttlMs: number}} [claimed]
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
