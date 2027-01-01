import {
  IDEMPOTENCY_KEY_PROCESSING_MESSAGE as processingMessage,
  conflictErrorResponse as makeConflictResponse
} from "./problem-json.js";
import {
  checkLookupConflicts as findLookupConflict,
  getCachedResponse as findCachedResponse,
  reconcileLookup as repairLookup
} from "./validation.js";

/**
 * @typedef {import("./store/interface.js").IdempotencyRecord} IdempotencyRecord
 * @typedef {import("./store/interface.js").IdempotencyStore} IdempotencyStore
 * @typedef {import("./store/interface.js").LookupResult} LookupResult
 * @typedef {import("./store/interface.js").StoredResponse} StoredResponse
 * @typedef {import("./resilience.js").ResilienceOptions} ResilienceOptions
 * @typedef {import("./resilience.js").IdempotencyCircuit} IdempotencyCircuit
 * @typedef {import("./problem-json.js").ProblemDetails} ProblemDetails
 */

/**
 * @template [Request=any]
 * @typedef {import("./default-options.js").IdempotencyOptions<Request>} IdempotencyOptions
 */

export { generateFingerprint } from "./fingerprint.js";
export {
  validateExcludeFields,
  validateIdempotencyKey,
  validateIdempotencyOptions,
  shouldProcessRequest
} from "./validation.js";
export {
  prepareStoredResponse,
  prepareCachedResponse,
  isSetCookieHeader
} from "./stored-response.js";
export { captureNodeResponse } from "./capture-node-response.js";
export { withResilience } from "./resilience.js";
export {
  IdempotencyClaimLostError,
  IdempotencyKeyExistsError
} from "./errors.js";
export { DEFAULT_OPTIONS as defaultOptions } from "./default-options.js";
export { applyDefaults } from "./apply-defaults.js";
export { toLoggable } from "./to-loggable.js";
export {
  keyValidationErrorResponse,
  missingKeyResponse,
  storeUnavailableResponse
} from "./problem-json.js";
export {
  parseAcceptHeader,
  selectResponseFormat,
  SUPPORTED_FORMATS
} from "./content-negotiation.js";
export { formatAsMarkdown } from "./markdown-formatter.js";

// These are constants because tsc drops a comment on a re-export.
/** @deprecated The next major version removes it. It has no replacement. */
export const reconcileLookup = repairLookup;
/** @deprecated The next major version removes it. It has no replacement. */
export const checkLookupConflicts = findLookupConflict;
/** @deprecated The next major version removes it. It has no replacement. */
export const getCachedResponse = findCachedResponse;
/** @deprecated The next major version removes it. It has no replacement. */
export const conflictErrorResponse = makeConflictResponse;
/** @deprecated The next major version removes it. It has no replacement. */
export const IDEMPOTENCY_KEY_PROCESSING_MESSAGE = processingMessage;
