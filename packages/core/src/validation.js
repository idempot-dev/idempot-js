import { DEFAULT_OPTIONS } from "./default-options.js";

/**
 * @typedef {import("./default-options.js").IdempotencyOptions} IdempotencyOptions
 * @typedef {import("./store/interface.js").IdempotencyStore} IdempotencyStore
 * @typedef {import("./store/interface.js").LookupResult} LookupResult
 */

const KNOWN_OPTIONS = Object.keys(DEFAULT_OPTIONS);
const KNOWN_RESILIENCE_OPTIONS = Object.keys(DEFAULT_OPTIONS.resilience);

/**
 * Bounds for the `minKeyLength` and `maxKeyLength` options. They limit what a
 * user can configure, and do not change when a default changes.
 */
const LOWEST_KEY_LENGTH = 21;
const HIGHEST_KEY_LENGTH = 255;

/**
 * Message returned when an idempotency key is already being processed by a
 * concurrent request. Exposed as a constant so that the request flow can use the
 * same text as `checkLookupConflicts` after a lost claim.
 * `conflictErrorResponse` recognizes a concurrent request by this value.
 */
export const IDEMPOTENCY_KEY_PROCESSING_MESSAGE =
  "A request with this idempotency key is already being processed";

/**
 * Validates that a value is a safe integer (not null, within safe range)
 * @param {*} value
 * @param {string} name
 * @throws {Error} if the value is not a safe integer
 */
function validateInteger(value, name) {
  if (value === null) {
    throw new Error(`${name} cannot be null`);
  }
  if (typeof value !== "number") {
    throw new Error(`${name} must be a number`);
  }
  if (!Number.isInteger(value)) {
    throw new Error(`${name} must be an integer`);
  }
  if (!Number.isSafeInteger(value)) {
    throw new Error(`${name} must be a safe integer`);
  }
}

/**
 * Validates an integer option with a minimum constraint
 * @param {*} value
 * @param {string} name
 * @param {number} min
 * @param {string} minError
 */
function validateIntegerAtLeast(value, name, min, minError) {
  validateInteger(value, name);
  if (value < min) {
    throw new Error(minError);
  }
}

/**
 * Validates an integer option within a range
 * @param {*} value
 * @param {string} name
 * @param {number} min
 * @param {number} max
 */
function validateIntegerInRange(value, name, min, max) {
  validateInteger(value, name);
  if (value < min || value > max) {
    throw new Error(`${name} must be between ${min} and ${max}`);
  }
}

const ONE_YEAR_MS = 365 * 24 * 60 * 60 * 1000;

/**
 * Validates a time to live: a positive integer, and at most 1 year
 * @param {*} value
 * @param {string} name
 */
function validateTimeToLive(value, name) {
  validateIntegerAtLeast(value, name, 1, `${name} must be greater than 0`);
  if (value > ONE_YEAR_MS) {
    throw new Error(
      `${name} must be less than or equal to 1 year (31536000000ms)`
    );
  }
}

/**
 * Validates that a value is a function, without a call to it
 * @param {*} value
 * @param {string} name
 */
function validateFunction(value, name) {
  if (value === null) {
    throw new Error(`${name} cannot be null`);
  }
  if (typeof value !== "function") {
    throw new Error(`${name} must be a function`);
  }
}

/**
 * Validates an optional option if present
 * @param {Object} obj
 * @param {string} key
 * @param {Function} validator
 */
function validateOptional(obj, key, validator) {
  if (key in obj) {
    const value = obj[key];
    if (value !== undefined) {
      validator(value, key);
    }
  }
}

/**
 * Rejects options that contain an unknown name, also if its value is `undefined`
 * @param {Object} options
 * @param {string[]} knownNames
 * @param {string} [prefix] - Goes before the name in the message
 * @throws {Error} if a name is unknown
 */
function rejectUnknownOptions(options, knownNames, prefix = "") {
  for (const name of Object.keys(options)) {
    if (!knownNames.includes(name)) {
      throw new Error(`Unknown option: ${prefix}${name}`);
    }
  }
}

const JSON_PATH_PREFIX = "$.";

/**
 * Tells if an entry of `excludeFields` is a JSONPath. All other entries are
 * names of fields at the root of the body.
 * @param {string} field
 * @returns {boolean}
 */
export const isJsonPath = (field) => field.startsWith(JSON_PATH_PREFIX);

/**
 * Validates the `excludeFields` option. The entries `null` and `undefined` are
 * valid and have no effect.
 * @param {string[]} fields
 * @returns {asserts fields is string[]}
 * @throws {Error} if `fields` is not an array, or an entry is not a string or
 *   is a JSONPath without a field
 */
export function validateExcludeFields(fields) {
  if (!Array.isArray(fields)) {
    throw new Error("excludeFields must be an array");
  }
  for (const field of fields) {
    if (field !== null && field !== undefined && typeof field !== "string") {
      throw new Error("excludeFields must contain only strings");
    }
    if (field === JSON_PATH_PREFIX) {
      throw new Error(`Invalid JSONPath: ${field}`);
    }
  }
}

/**
 * Validates that the store has the methods that a request uses. A store must
 * also have `close`, but only the application calls that method.
 * @param {*} store - expected to be non-null (null check done by caller)
 */
function validateStore(store) {
  if (typeof store !== "object" || Array.isArray(store)) {
    throw new Error("store must be an object");
  }

  /** @type {Array<keyof IdempotencyStore>} */
  const requiredMethods = ["lookup", "startProcessing", "complete"];
  for (const method of requiredMethods) {
    if (typeof store[method] !== "function") {
      throw new Error(`store must have a ${method} method`);
    }
  }
}

/**
 * Validates resilience options
 * @param {*} resilience - expected to be non-null (null check done by caller)
 */
function validateResilienceOptions(resilience) {
  if (typeof resilience !== "object" || Array.isArray(resilience)) {
    throw new Error("resilience must be an object");
  }

  rejectUnknownOptions(resilience, KNOWN_RESILIENCE_OPTIONS, "resilience.");

  // Validate positive integer options
  validateOptional(resilience, "timeoutMs", (v) =>
    validateIntegerAtLeast(
      v,
      "resilience.timeoutMs",
      1,
      "resilience.timeoutMs must be greater than 0"
    )
  );

  validateOptional(resilience, "resetTimeoutMs", (v) =>
    validateIntegerAtLeast(
      v,
      "resilience.resetTimeoutMs",
      1,
      "resilience.resetTimeoutMs must be greater than 0"
    )
  );

  validateOptional(resilience, "volumeThreshold", (v) =>
    validateIntegerAtLeast(
      v,
      "resilience.volumeThreshold",
      1,
      "resilience.volumeThreshold must be greater than 0"
    )
  );

  // Validate non-negative integer options
  validateOptional(resilience, "maxRetries", (v) =>
    validateIntegerAtLeast(
      v,
      "resilience.maxRetries",
      0,
      "resilience.maxRetries must be greater than or equal to 0"
    )
  );

  validateOptional(resilience, "retryDelayMs", (v) =>
    validateIntegerAtLeast(
      v,
      "resilience.retryDelayMs",
      0,
      "resilience.retryDelayMs must be greater than or equal to 0"
    )
  );

  // Validate percentage option
  validateOptional(resilience, "errorThresholdPercentage", (v) =>
    validateIntegerInRange(v, "resilience.errorThresholdPercentage", 0, 100)
  );
}

/**
 * Validates idempotency options. It accepts `scope`, but only the internal
 * request flow applies it. An adapter that calls the store itself must reject
 * `scope`, because else its users share their keys.
 * @param {Partial<Record<keyof IdempotencyOptions, unknown>>} [options]
 * @throws {Error} if any option is invalid
 */
export function validateIdempotencyOptions(options = {}) {
  if (options === null) {
    throw new Error("options cannot be null");
  }
  if (typeof options !== "object" || Array.isArray(options)) {
    throw new Error("options must be an object");
  }

  rejectUnknownOptions(options, KNOWN_OPTIONS);

  // Validate required: boolean
  validateOptional(options, "required", (v, name) => {
    if (v === null) {
      throw new Error(`${name} cannot be null`);
    }
    if (typeof v !== "boolean") {
      throw new Error(`${name} must be a boolean`);
    }
  });

  validateOptional(options, "ttlMs", validateTimeToLive);
  validateOptional(options, "lockTtlMs", validateTimeToLive);

  // Validate excludeFields: array of strings
  validateOptional(options, "excludeFields", (v, name) => {
    if (v === null) {
      throw new Error(`${name} cannot be null`);
    }
    validateExcludeFields(v);
  });

  // Validate store: object with required methods
  validateOptional(options, "store", (v, name) => {
    if (v === null) {
      throw new Error(`${name} cannot be null`);
    }
    validateStore(v);
  });

  // Validate minKeyLength: integer within the bounds
  validateOptional(options, "minKeyLength", (v, name) => {
    validateInteger(v, name);
    if (v < LOWEST_KEY_LENGTH) {
      throw new Error(
        `${name} must be at least ${LOWEST_KEY_LENGTH} (nanoid default)`
      );
    }
    if (v > HIGHEST_KEY_LENGTH) {
      throw new Error(`${name} must be at most ${HIGHEST_KEY_LENGTH}`);
    }
  });

  // Validate maxKeyLength: integer within the bounds
  validateOptional(options, "maxKeyLength", (v, name) => {
    validateInteger(v, name);
    if (v < LOWEST_KEY_LENGTH) {
      throw new Error(`${name} must be at least ${LOWEST_KEY_LENGTH}`);
    }
    if (v > HIGHEST_KEY_LENGTH) {
      throw new Error(`${name} must be at most ${HIGHEST_KEY_LENGTH}`);
    }
  });

  // Cross-field validation: maxKeyLength >= minKeyLength
  const { minKeyLength, maxKeyLength } = options;
  if (minKeyLength !== undefined && maxKeyLength !== undefined) {
    if (maxKeyLength < minKeyLength) {
      throw new Error(
        "maxKeyLength must be greater than or equal to minKeyLength"
      );
    }
  }

  // Validate retryAfterMs: positive integer or false
  validateOptional(options, "retryAfterMs", (v, name) => {
    if (v !== false) {
      validateIntegerAtLeast(
        v,
        name,
        1,
        `${name} must be greater than 0, or false`
      );
    }
  });

  validateOptional(options, "scope", validateFunction);
  validateOptional(options, "errorFormatter", validateFunction);

  // Validate resilience: nested object
  validateOptional(options, "resilience", (v, name) => {
    if (v === null) {
      throw new Error(`${name} cannot be null`);
    }
    validateResilienceOptions(v);
  });
}

/**
 * Reconcile a torn lookup result. Stores that read the key record and the
 * fingerprint index in separate reads (e.g. DynamoDB GetItem + GSI query, or
 * two SQL/Redis reads) can observe a window between them: the key read misses
 * a record that the fingerprint read then finds. When both refer to the same
 * key, the fingerprint record *is* the key's record, so promote it. This lets
 * the normal conflict and cached-response logic see a record that a torn read
 * would otherwise hide, preventing an uncached duplicate execution.
 * @param {LookupResult} lookup
 * @param {string} key - The request key
 * @returns {LookupResult}
 */
export function reconcileLookup(lookup, key) {
  if (
    !lookup.byKey &&
    lookup.byFingerprint &&
    lookup.byFingerprint.key === key
  ) {
    return { ...lookup, byKey: lookup.byFingerprint };
  }
  return lookup;
}

/**
 * Checks the length of an idempotency key and rejects commas. A limit that is
 * not given has the value from `defaultOptions`.
 * @param {string} key
 * @param {Object} options
 * @param {number} [options.minKeyLength] - Minimum allowed key length
 * @param {number} [options.maxKeyLength] - Maximum allowed key length
 * @returns {{valid: true, error?: undefined} | {valid: false, error: string}}
 */
export function validateIdempotencyKey(key, options = {}) {
  const {
    minKeyLength = DEFAULT_OPTIONS.minKeyLength,
    maxKeyLength = DEFAULT_OPTIONS.maxKeyLength
  } = options;
  if (key.length < minKeyLength || key.length > maxKeyLength) {
    return {
      valid: false,
      error: `Idempotency-Key must be between ${minKeyLength}-${maxKeyLength} characters`
    };
  }
  if (key.includes(",")) {
    return {
      valid: false,
      error: "Idempotency-Key cannot contain commas (multiple keys not allowed)"
    };
  }
  return { valid: true };
}

/**
 * Finds the reason why a request must not run, from the records in the store.
 * The first match applies:
 * 1. The key was used with a different payload (422).
 * 2. A request with the key is in progress (409).
 * 3. The payload was used with a different key (409).
 *
 * A completed request with the same key and payload is not a conflict: see
 * `getCachedResponse`.
 * @param {LookupResult} lookup
 * @param {string} key
 * @param {string} fingerprint
 * @returns {{conflict: false, status?: undefined, error?: undefined} | {conflict: true, status: number, error: string}}
 */
export function checkLookupConflicts(lookup, key, fingerprint) {
  if (lookup.byKey && lookup.byKey.fingerprint !== fingerprint) {
    return {
      conflict: true,
      status: 422,
      error: "Idempotency key reused with different request payload"
    };
  }

  if (lookup.byKey?.status === "processing") {
    return {
      conflict: true,
      status: 409,
      error: IDEMPOTENCY_KEY_PROCESSING_MESSAGE
    };
  }

  if (lookup.byFingerprint && lookup.byFingerprint.key !== key) {
    return {
      conflict: true,
      status: 409,
      error:
        "This request was already processed with a different idempotency key"
    };
  }

  return { conflict: false };
}

/**
 * Tells if idempotency applies to an HTTP method: only to `POST` and `PATCH`.
 * @param {string} method - In upper case
 * @returns {boolean}
 */
export function shouldProcessRequest(method) {
  return method === "POST" || method === "PATCH";
}

/**
 * Gets the stored response of the completed request with the same key. Call
 * `checkLookupConflicts` first, because this function does not compare the
 * payloads.
 * @param {LookupResult} lookup
 * @returns {any | null} the response, or `null` if there is none to replay
 */
export function getCachedResponse(lookup) {
  if (lookup.byKey?.status === "complete" && lookup.byKey.response) {
    return lookup.byKey.response;
  }
  return null;
}
