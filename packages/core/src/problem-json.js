/**
 * RFC 9457 Problem Details for HTTP APIs
 * @module problem-json
 */

import { IDEMPOTENCY_KEY_PROCESSING_MESSAGE } from "./validation.js";

/**
 * @typedef {Object} ProblemDetails
 * @property {string} type - URI of the problem type
 * @property {string} title
 * @property {string} detail
 * @property {number} status - HTTP status code
 * @property {string} instance - Unique URI of this error
 * @property {boolean} retryable - True if a retry of the same request can succeed
 * @property {string} [idempotency_key] - The key from the request
 */

const SPEC_URL =
  "https://datatracker.ietf.org/doc/html/draft-ietf-httpapi-idempotency-key-header-07";

/**
 * Build the problem response for a conflict. Only the error
 * `IDEMPOTENCY_KEY_PROCESSING_MESSAGE` gives a retryable response.
 * @param {number} status - HTTP status code (409 or 422)
 * @param {string} error - Error message from `checkLookupConflicts`, or
 *   `IDEMPOTENCY_KEY_PROCESSING_MESSAGE`
 * @param {Object} options
 * @param {string} options.instance - Unique error instance URI
 * @param {string} [options.idempotencyKey] - The idempotency key from request
 * @returns {ProblemDetails} RFC 9457 problem response
 */
export function conflictErrorResponse(
  status,
  error,
  options = /** @type {any} */ ({})
) {
  const { instance, idempotencyKey } = options;
  const isConcurrent = error === IDEMPOTENCY_KEY_PROCESSING_MESSAGE;

  /** @type {ProblemDetails} */
  const response = {
    type: `${SPEC_URL}#section-${status === 409 && isConcurrent ? "2.6" : "2.2"}`,
    title: isConcurrent
      ? "A request is outstanding for this Idempotency-Key"
      : status === 409
        ? "Fingerprint conflict"
        : "Idempotency-Key is already used",
    detail: error,
    status,
    instance,
    retryable: isConcurrent
  };

  if (idempotencyKey !== undefined) {
    response.idempotency_key = idempotencyKey;
  }

  return response;
}

/**
 * @param {Object} options
 * @param {number} options.status - HTTP status code
 * @param {string} options.instance - Unique error instance URI
 * @returns {ProblemDetails} RFC 9457 problem response
 */
export function missingKeyResponse(options = /** @type {any} */ ({})) {
  const { status, instance } = options;

  return {
    type: `${SPEC_URL}#section-2.1`,
    title: "Idempotency-Key is missing",
    detail:
      "This operation is idempotent and it requires correct usage of Idempotency Key.",
    status,
    instance,
    retryable: false
  };
}

/**
 * @param {string} error - Validation error message
 * @param {Object} options
 * @param {number} options.status - HTTP status code
 * @param {string} options.instance - Unique error instance URI
 * @param {string} [options.idempotencyKey] - The idempotency key from request
 * @returns {ProblemDetails} RFC 9457 problem response
 */
export function keyValidationErrorResponse(
  error,
  options = /** @type {any} */ ({})
) {
  const { status, instance, idempotencyKey } = options;

  /** @type {ProblemDetails} */
  const response = {
    type: `${SPEC_URL}#section-2.1`,
    title: "Invalid Idempotency-Key",
    detail: error,
    status,
    instance,
    retryable: false
  };

  if (idempotencyKey !== undefined) {
    response.idempotency_key = idempotencyKey;
  }

  return response;
}

/**
 * The body has more nested levels than the runtime can process (not in spec)
 * @param {Object} options
 * @param {number} options.status - HTTP status code
 * @param {string} options.instance - Unique error instance URI
 * @param {string} options.idempotencyKey - The idempotency key from request
 * @returns {ProblemDetails} RFC 9457 problem response
 */
export function nestedTooDeeplyResponse({ status, instance, idempotencyKey }) {
  return {
    type: "https://js.idempot.dev/problems#body-nested-too-deeply",
    title: "Request body is nested too deeply",
    detail:
      "The request body has too many nested levels. Send a body with fewer levels.",
    status,
    instance,
    retryable: false,
    idempotency_key: idempotencyKey
  };
}

/**
 * The application cannot tell who owns the key (infrastructure error, not in
 * spec). The request did not use the store, so a retry is safe.
 * @param {Object} options
 * @param {number} options.status - HTTP status code
 * @param {string} options.instance - Unique error instance URI
 * @returns {ProblemDetails} RFC 9457 problem response
 */
export function scopeUnavailableResponse({ status, instance }) {
  return {
    type: "https://js.idempot.dev/problems#scope-unavailable",
    title: "Request scope is unavailable",
    detail:
      "The server cannot find the scope of the idempotency key. Please retry.",
    status,
    instance,
    retryable: true
  };
}

/**
 * Store unavailable error (infrastructure error, not in spec)
 * @param {Object} options
 * @param {number} options.status - HTTP status code
 * @param {string} options.instance - Unique error instance URI
 * @returns {ProblemDetails} RFC 9457 problem response
 */
export function storeUnavailableResponse(options = /** @type {any} */ ({})) {
  const { status, instance } = options;

  return {
    type: "https://js.idempot.dev/problems#store-unavailable",
    title: "Service temporarily unavailable",
    detail: "The idempotency store is temporarily unavailable. Please retry.",
    status,
    instance,
    retryable: true
  };
}
