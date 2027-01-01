import { DEFAULT_OPTIONS } from "./default-options.js";
import { CONFLICTS } from "./problem-json.js";

/**
 * @typedef {import("./default-options.js").IdempotencyOptions} IdempotencyOptions
 * @typedef {import("./resilience.js").ResilienceOptions} ResilienceOptions
 * @typedef {import("./store/interface.js").IdempotencyStore} IdempotencyStore
 * @typedef {import("./problem-json.js").ConflictReason} ConflictReason
 * @typedef {import("./store/interface.js").IdempotencyRecord} IdempotencyRecord
 * @typedef {import("./store/interface.js").LookupResult} LookupResult
 * @typedef {import("./store/interface.js").StoredResponse} StoredResponse
 */

/**
 * Bounds for the `minKeyLength` and `maxKeyLength` options. They limit what a
 * user can configure, and do not change when a default changes.
 */
const LOWEST_KEY_LENGTH = 21;
const HIGHEST_KEY_LENGTH = 255;

const ONE_YEAR_MS = 365 * 24 * 60 * 60 * 1000;

/**
 * Checks the value of one option, which is not `null` or `undefined`. It throws
 * an error that contains `path`, for example `resilience.timeoutMs`.
 * @typedef {(value: any, path: string) => void} Rule
 */

/**
 * Makes the rule for an option that must be a safe integer within limits. The
 * messages `tooLow` and `tooHigh` go after the path of the option.
 * @param {{min: number, tooLow: string, max?: number, tooHigh?: string}} limits
 * @returns {Rule}
 */
function integer({ min, tooLow, max = Number.MAX_SAFE_INTEGER, tooHigh }) {
  return (value, path) => {
    if (typeof value !== "number") {
      throw new Error(`${path} must be a number`);
    }
    if (!Number.isInteger(value)) {
      throw new Error(`${path} must be an integer`);
    }
    if (!Number.isSafeInteger(value)) {
      throw new Error(`${path} must be a safe integer`);
    }
    if (value < min) {
      throw new Error(`${path} ${tooLow}`);
    }
    if (value > max) {
      throw new Error(`${path} ${tooHigh}`);
    }
  };
}

/** @type {Rule} */
function validateBoolean(value, path) {
  if (typeof value !== "boolean") {
    throw new Error(`${path} must be a boolean`);
  }
}

/** @type {Rule} */
function validateFunction(value, path) {
  if (typeof value !== "function") {
    throw new Error(`${path} must be a function`);
  }
}

/** @type {Rule} */
function validateObject(value, path) {
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${path} must be an object`);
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
 * @type {Rule}
 */
function validateStore(store, path) {
  validateObject(store, path);

  /** @type {Array<keyof IdempotencyStore>} */
  const requiredMethods = ["lookup", "startProcessing", "complete"];
  for (const method of requiredMethods) {
    if (typeof store[method] !== "function") {
      throw new Error(`${path} must have a ${method} method`);
    }
  }
}

const POSITIVE = integer({ min: 1, tooLow: "must be greater than 0" });
const NOT_NEGATIVE = integer({
  min: 0,
  tooLow: "must be greater than or equal to 0"
});
const TIME_TO_LIVE = integer({
  min: 1,
  tooLow: "must be greater than 0",
  max: ONE_YEAR_MS,
  tooHigh: "must be less than or equal to 1 year (31536000000ms)"
});
const RETRY_AFTER = integer({
  min: 1,
  tooLow: "must be greater than 0, or false"
});

/** @type {Record<keyof ResilienceOptions, Rule>} */
const RESILIENCE_RULES = {
  timeoutMs: POSITIVE,
  resetTimeoutMs: POSITIVE,
  volumeThreshold: POSITIVE,
  maxRetries: NOT_NEGATIVE,
  retryDelayMs: NOT_NEGATIVE,
  errorThresholdPercentage: integer({
    min: 0,
    tooLow: "must be between 0 and 100",
    max: 100,
    tooHigh: "must be between 0 and 100"
  })
};

/**
 * The rule of each option. The type check fails if an option has no rule.
 * @type {Record<keyof IdempotencyOptions, Rule>}
 */
const OPTION_RULES = {
  required: validateBoolean,
  ttlMs: TIME_TO_LIVE,
  lockTtlMs: TIME_TO_LIVE,
  excludeFields: validateExcludeFields,
  store: validateStore,
  minKeyLength: integer({
    min: LOWEST_KEY_LENGTH,
    tooLow: `must be at least ${LOWEST_KEY_LENGTH} (nanoid default)`,
    max: HIGHEST_KEY_LENGTH,
    tooHigh: `must be at most ${HIGHEST_KEY_LENGTH}`
  }),
  maxKeyLength: integer({
    min: LOWEST_KEY_LENGTH,
    tooLow: `must be at least ${LOWEST_KEY_LENGTH}`,
    max: HIGHEST_KEY_LENGTH,
    tooHigh: `must be at most ${HIGHEST_KEY_LENGTH}`
  }),
  retryAfterMs: (value, path) => {
    if (value !== false) {
      RETRY_AFTER(value, path);
    }
  },
  scope: validateFunction,
  errorFormatter: validateFunction,
  resilience: (value, path) => {
    validateObject(value, path);
    applyRules(value, RESILIENCE_RULES, `${path}.`);
  }
};

/**
 * Applies its rule to each option that is not `undefined`. Rejects `null`, and
 * also an unknown name with the value `undefined`.
 * @param {Record<string, unknown>} options
 * @param {Record<string, Rule>} rules
 * @param {string} [prefix] - Goes before the name in the messages
 * @throws {Error} if a name is unknown or a value is invalid
 */
function applyRules(options, rules, prefix = "") {
  for (const name of Object.keys(options)) {
    if (!Object.hasOwn(rules, name)) {
      throw new Error(`Unknown option: ${prefix}${name}`);
    }
  }
  for (const [name, rule] of Object.entries(rules)) {
    const value = options[name];
    if (value === null) {
      throw new Error(`${prefix}${name} cannot be null`);
    }
    if (value !== undefined) {
      rule(value, prefix + name);
    }
  }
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
  validateObject(options, "options");
  applyRules(options, OPTION_RULES);

  // The comparison is false if one of the options is undefined.
  const { minKeyLength, maxKeyLength } = options;
  if (maxKeyLength < minKeyLength) {
    throw new Error(
      "maxKeyLength must be greater than or equal to minKeyLength"
    );
  }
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
 * Tells what the records of a lookup mean for a request. The first match
 * applies:
 * 1. The key was used with a different payload: a conflict.
 * 2. A request with the key is in progress: a conflict.
 * 3. The payload was used with a different key: a conflict.
 * 4. The record of the key has a response: a replay.
 * 5. The record of the key has no response: it is damaged.
 * @param {LookupResult} lookup
 * @param {string} key
 * @param {string} fingerprint
 * @returns {{kind: "conflict", reason: ConflictReason} | {kind: "replay", response: StoredResponse} | {kind: "damaged", record: IdempotencyRecord} | {kind: "none"}}
 */
export function classifyLookup(lookup, key, fingerprint) {
  const reconciled = reconcileLookup(lookup, key);
  const reason = findConflict(reconciled, key, fingerprint);
  if (reason) {
    return { kind: "conflict", reason };
  }
  const record = reconciled.byKey;
  if (!record) {
    return { kind: "none" };
  }
  const response = getCachedResponse(reconciled);
  return response ? { kind: "replay", response } : { kind: "damaged", record };
}

/**
 * @param {LookupResult} lookup
 * @param {string} key
 * @param {string} fingerprint
 * @returns {ConflictReason | undefined}
 */
function findConflict({ byKey, byFingerprint }, key, fingerprint) {
  if (byKey && byKey.fingerprint !== fingerprint) {
    return "payload-mismatch";
  }
  if (byKey?.status === "processing") {
    return "in-progress";
  }
  if (byFingerprint && byFingerprint.key !== key) {
    return "key-mismatch";
  }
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
  const reason = findConflict(lookup, key, fingerprint);
  if (!reason) {
    return { conflict: false };
  }
  const { status, detail } = CONFLICTS[reason];
  return { conflict: true, status, error: detail };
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
