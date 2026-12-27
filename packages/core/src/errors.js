/**
 * The errors that a store throws to tell the middleware what occurred to a
 * claim. Neither of them is a failure of the store.
 * @module errors
 */

/**
 * Raised by a store when an insert races an existing idempotency key. Carries
 * the original driver error as `cause` for diagnostics. The middleware treats
 * this as a spec-compliant request conflict (409/200) rather than a store
 * outage.
 */
export class IdempotencyKeyExistsError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = "IdempotencyKeyExistsError";
  }
}

/**
 * Raised by a store when a request saves its response, but no longer holds its
 * claim: its time ended and another request claimed the key, or the record was
 * deleted. The response is not saved.
 */
export class IdempotencyClaimLostError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = "IdempotencyClaimLostError";
  }
}
