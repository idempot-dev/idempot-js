import { DEFAULT_RESILIENCE_OPTIONS } from "./resilience.js";

/**
 * @typedef {import("./store/interface.js").IdempotencyStore} IdempotencyStore
 * @typedef {import("./resilience.js").ResilienceOptions} ResilienceOptions
 */

/**
 * @template [Request=any] - The request of the framework, which `scope` gets
 * @typedef {Object} IdempotencyOptions
 * @property {boolean} [required] - Whether the Idempotency-Key header is required for all requests
 * @property {number} [ttlMs] - Time-to-live in milliseconds for idempotency records
 * @property {number} [lockTtlMs] - Time in milliseconds that a request in progress holds its key. If a handler runs longer, a retry can run it again. If it is more than `ttlMs`, `ttlMs` applies. It has an effect only if the store supports it: see the `IdempotencyStore` interface.
 * @property {string[]} [excludeFields] - Body fields to exclude when generating the request fingerprint
 * @property {IdempotencyStore} store - The storage backend for persisting idempotency records
 * @property {number} [maxKeyLength] - Maximum allowed length for the Idempotency-Key header value
 * @property {number} [minKeyLength] - Minimum allowed length for the Idempotency-Key header value (default: 21)
 * @property {ResilienceOptions} [resilience] - Circuit breaker and retry configuration for store operations
 * @property {number | false} [retryAfterMs] - Time in milliseconds that a client must wait before it retries a request that is still in progress. The `Retry-After` header of the 409 response gives it in whole seconds, rounded up. With `false`, the response does not have the header.
 * @property {(request: Request) => string | number | undefined} [scope] - Gives the user, the tenant or another owner of the idempotency key, so that two owners cannot get the response of each other. `undefined` means that the request has no owner. It must be synchronous and must not read the body. If it throws or gives another value, the client gets a 503 and the handler does not run.
 * @property {ErrorFormatter} [errorFormatter] - Optional function to transform RFC 9457 problem details into a custom error response body. Only applied to JSON responses; markdown responses remain unchanged.
 */

/**
 * Makes the body of an error response. It must be synchronous and return a value
 * that JSON can contain. If it fails, the client gets the RFC 9457 response.
 * @typedef {(problem: import("./problem-json.js").ProblemDetails) => unknown} ErrorFormatter
 */

/** @type {Required<IdempotencyOptions>} */
const DEFAULT_OPTIONS = {
  /** Whether the Idempotency-Key header is required.
   *  When false, requests without the header pass through unchanged.
   *  Setting required to false is generally NOT RECOMMENDED, but can be helpful during rollout of idempotency for endpoints.
   */
  required: true,

  /** Time-to-live in milliseconds for storing idempotency records. Default is 24 hours (86400000ms). */
  ttlMs: 86400000,

  /** Time that a request in progress holds its key. Default is 15 minutes (900000ms). A short time runs a slow handler twice, and a long time blocks the key after a crash. */
  lockTtlMs: 900000,

  /** List of body fields to exclude when generating the fingerprint. Useful for fields that change on every request (e.g., timestamps). */
  excludeFields: [],

  /** The storage backend for persisting idempotency records. Must be provided by the user. */
  store: /** @type {any} */ (null),

  /** Maximum allowed length for the Idempotency-Key header value. Default is 255 characters. */
  maxKeyLength: 255,

  /** Minimum allowed length for the Idempotency-Key header value. Default is 21 characters (nanoid default). */
  minKeyLength: 21,

  /** Time before a client retries a request that is still in progress. The library cannot know how long the request takes, so this is a hint. */
  retryAfterMs: 1000,

  /** Optional function that gives the owner of an idempotency key. Without it, all clients share their keys. */
  scope: undefined,

  /** Optional function to transform RFC 9457 problem details into a custom error response body. */
  errorFormatter: undefined,

  /** Configuration for the circuit breaker and retry logic when interacting with the store. */
  resilience: { ...DEFAULT_RESILIENCE_OPTIONS }
};

export { DEFAULT_OPTIONS };
