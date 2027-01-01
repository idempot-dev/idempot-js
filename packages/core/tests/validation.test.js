import { test } from "tap";
import {
  validateExcludeFields,
  validateIdempotencyKey,
  validateIdempotencyOptions,
  checkLookupConflicts,
  reconcileLookup,
  shouldProcessRequest,
  getCachedResponse
} from "@idempot/core";
import { classifyLookup } from "../src/validation.js";

test("validateExcludeFields - accepts valid array", (t) => {
  t.doesNotThrow(() => validateExcludeFields(["foo", "bar"]));
  t.doesNotThrow(() => validateExcludeFields([]));
  t.doesNotThrow(() => validateExcludeFields(["$.foo", "$.bar"]));
  t.doesNotThrow(() =>
    validateExcludeFields(["timestamp", "$.data.timestamp"])
  );
  t.end();
});

test("validateExcludeFields - accepts null and undefined in array", (t) => {
  t.doesNotThrow(() => validateExcludeFields([null]));
  t.doesNotThrow(() => validateExcludeFields([undefined]));
  t.doesNotThrow(() => validateExcludeFields(["foo", null, undefined]));
  t.end();
});

test("validateExcludeFields - throws if not an array", (t) => {
  t.throws(() => validateExcludeFields("foo"), {
    message: "excludeFields must be an array"
  });
  t.throws(() => validateExcludeFields({}), {
    message: "excludeFields must be an array"
  });
  t.throws(() => validateExcludeFields(123), {
    message: "excludeFields must be an array"
  });
  t.end();
});

test("validateExcludeFields - throws for non-string values", (t) => {
  t.throws(() => validateExcludeFields([123]), {
    message: "excludeFields must contain only strings"
  });
  t.throws(() => validateExcludeFields([{}]), {
    message: "excludeFields must contain only strings"
  });
  t.throws(() => validateExcludeFields([[]]), {
    message: "excludeFields must contain only strings"
  });
  t.end();
});

test("validateExcludeFields - throws for invalid JSONPath", (t) => {
  t.throws(() => validateExcludeFields(["$."]), {
    message: "Invalid JSONPath: $."
  });
  t.end();
});

// validateIdempotencyKey tests
test("validateIdempotencyKey - accepts valid key", (t) => {
  const result = validateIdempotencyKey("valid-key-21-characters", {
    maxKeyLength: 255
  });
  t.equal(result.valid, true);
  t.equal(result.error, undefined);
  t.end();
});

test("validateIdempotencyKey - rejects key shorter than default minKeyLength", (t) => {
  const result = validateIdempotencyKey("short", { maxKeyLength: 255 });
  t.equal(result.valid, false);
  t.equal(result.error, "Idempotency-Key must be between 21-255 characters");
  t.end();
});

test("validateIdempotencyKey - rejects too long key", (t) => {
  const longKey = "x".repeat(256);
  const result = validateIdempotencyKey(longKey, { maxKeyLength: 255 });
  t.equal(result.valid, false);
  t.match(result.error, /between 21-255 characters/i);
  t.end();
});

test("validateIdempotencyKey - accepts key at minKeyLength boundary", (t) => {
  const result = validateIdempotencyKey("exactly-21-characters", {
    minKeyLength: 21,
    maxKeyLength: 255
  });
  t.equal(result.valid, true);
  t.end();
});

test("validateIdempotencyKey - uses the default limits when no options are given", (t) => {
  const error = "Idempotency-Key must be between 21-255 characters";
  t.strictSame(validateIdempotencyKey("x".repeat(20)), { valid: false, error });
  t.strictSame(validateIdempotencyKey("x".repeat(21)), { valid: true });
  t.strictSame(validateIdempotencyKey("x".repeat(255)), { valid: true });
  t.strictSame(validateIdempotencyKey("x".repeat(256)), {
    valid: false,
    error
  });
  t.end();
});

test("validateIdempotencyOptions - rejects minKeyLength below 21", (t) => {
  t.throws(() => validateIdempotencyOptions({ minKeyLength: 20 }), {
    message: "minKeyLength must be at least 21 (nanoid default)"
  });
  t.doesNotThrow(() => validateIdempotencyOptions({ minKeyLength: 21 }));
  t.doesNotThrow(() => validateIdempotencyOptions({}));
  t.end();
});

test("validateIdempotencyOptions - rejects key length limits above 255", (t) => {
  for (const name of ["minKeyLength", "maxKeyLength"]) {
    t.throws(() => validateIdempotencyOptions({ [name]: 256 }), {
      message: `${name} must be at most 255`
    });
    t.doesNotThrow(() => validateIdempotencyOptions({ [name]: 255 }));
  }
  t.end();
});

// Additional validateIdempotencyOptions tests for coverage
test("validateIdempotencyOptions - rejects non-integer values", (t) => {
  t.throws(() => validateIdempotencyOptions({ minKeyLength: 21.5 }), {
    message: "minKeyLength must be an integer"
  });
  t.throws(() => validateIdempotencyOptions({ ttlMs: 1000.5 }), {
    message: "ttlMs must be an integer"
  });
  t.end();
});

test("validateIdempotencyOptions - rejects unsafe integers", (t) => {
  const unsafeInteger = Number.MAX_SAFE_INTEGER + 1;
  t.throws(() => validateIdempotencyOptions({ minKeyLength: unsafeInteger }), {
    message: "minKeyLength must be a safe integer"
  });
  t.throws(() => validateIdempotencyOptions({ ttlMs: unsafeInteger }), {
    message: "ttlMs must be a safe integer"
  });
  t.end();
});

test("validateIdempotencyOptions - rejects ttlMs greater than 1 year", (t) => {
  const ONE_YEAR_MS = 365 * 24 * 60 * 60 * 1000;
  t.throws(() => validateIdempotencyOptions({ ttlMs: ONE_YEAR_MS + 1 }), {
    message: "ttlMs must be less than or equal to 1 year (31536000000ms)"
  });
  t.doesNotThrow(() => validateIdempotencyOptions({ ttlMs: ONE_YEAR_MS }));
  t.end();
});

test("validateIdempotencyKey - rejects keys containing commas", (t) => {
  const result = validateIdempotencyKey("key-with,comma-21chars");
  t.equal(result.valid, false);
  t.match(result.error, /cannot contain commas/);
  t.end();
});

test("validateIdempotencyOptions - does not call scope", (t) => {
  t.doesNotThrow(() =>
    validateIdempotencyOptions({ scope: () => t.fail("called scope") })
  );
  t.end();
});

test("validateIdempotencyOptions - accepts errorFormatter as function", (t) => {
  t.doesNotThrow(() =>
    validateIdempotencyOptions({ errorFormatter: (problem) => problem })
  );
  t.end();
});

test("validateIdempotencyOptions - rejects non-function errorFormatter", (t) => {
  t.throws(
    () => validateIdempotencyOptions({ errorFormatter: "not a function" }),
    {
      message: "errorFormatter must be a function"
    }
  );
  t.throws(() => validateIdempotencyOptions({ errorFormatter: 123 }), {
    message: "errorFormatter must be a function"
  });
  t.throws(() => validateIdempotencyOptions({ errorFormatter: {} }), {
    message: "errorFormatter must be a function"
  });
  t.end();
});

test("validateIdempotencyOptions - rejects null errorFormatter", (t) => {
  t.throws(() => validateIdempotencyOptions({ errorFormatter: null }), {
    message: "errorFormatter cannot be null"
  });
  t.end();
});

// checkLookupConflicts tests
test("checkLookupConflicts - no conflicts when lookup is empty", (t) => {
  const lookup = { byKey: null, byFingerprint: null };
  const result = checkLookupConflicts(lookup, "key", "fp");
  t.equal(result.conflict, false);
  t.end();
});

test("checkLookupConflicts - detects processing conflict", (t) => {
  const lookup = {
    byKey: { status: "processing", fingerprint: "fp" },
    byFingerprint: null
  };
  const result = checkLookupConflicts(lookup, "key", "fp");
  t.equal(result.conflict, true);
  t.equal(result.status, 409);
  t.match(result.error, /already being processed/i);
  t.end();
});

test("checkLookupConflicts - 422 wins over 409 when processing record has different payload", (t) => {
  const lookup = {
    byKey: { status: "processing", fingerprint: "winner-fp" },
    byFingerprint: null
  };
  const result = checkLookupConflicts(lookup, "key", "loser-fp");
  t.equal(result.conflict, true);
  t.equal(result.status, 422);
  t.match(result.error, /different request payload/i);
  t.end();
});

test("checkLookupConflicts - detects fingerprint mismatch", (t) => {
  const lookup = {
    byKey: null,
    byFingerprint: { key: "different-key" }
  };
  const result = checkLookupConflicts(lookup, "key", "fp");
  t.equal(result.conflict, true);
  t.equal(result.status, 409);
  t.match(result.error, /different idempotency key/i);
  t.end();
});

test("checkLookupConflicts - detects key reuse with different payload", (t) => {
  const lookup = {
    byKey: { status: "complete", fingerprint: "different-fp" },
    byFingerprint: null
  };
  const result = checkLookupConflicts(lookup, "key", "fp");
  t.equal(result.conflict, true);
  t.equal(result.status, 422);
  t.match(result.error, /different request payload/i);
  t.end();
});

test("checkLookupConflicts - no conflict for matching key and fingerprint", (t) => {
  const lookup = {
    byKey: { status: "complete", fingerprint: "fp" },
    byFingerprint: { key: "key" }
  };
  const result = checkLookupConflicts(lookup, "key", "fp");
  t.equal(result.conflict, false);
  t.end();
});

// classifyLookup tests
const response = { status: 200, headers: {}, body: "{}" };
const complete = {
  key: "key",
  fingerprint: "fp",
  status: "complete",
  response,
  expiresAt: 1
};
const processing = { ...complete, status: "processing", response: undefined };
const damaged = { ...complete, response: undefined };
const otherKey = { ...complete, key: "other-key" };

for (const [name, byKey, byFingerprint, expected] of [
  ["no record", null, null, { kind: "none" }],
  ["a complete record", complete, complete, { kind: "replay", response }],
  [
    "a record in progress",
    processing,
    processing,
    { kind: "conflict", reason: "in-progress" }
  ],
  [
    "a record without a response",
    damaged,
    damaged,
    { kind: "damaged", record: damaged }
  ],
  [
    "a complete record with a different payload",
    { ...complete, fingerprint: "other-fp" },
    null,
    { kind: "conflict", reason: "payload-mismatch" }
  ],
  [
    "a different payload in progress, and a different key",
    { ...processing, fingerprint: "other-fp" },
    otherKey,
    { kind: "conflict", reason: "payload-mismatch" }
  ],
  [
    "a record in progress, and a different key",
    processing,
    otherKey,
    { kind: "conflict", reason: "in-progress" }
  ],
  [
    "a complete record, and a different key",
    complete,
    otherKey,
    { kind: "conflict", reason: "key-mismatch" }
  ],
  [
    "only a different key",
    null,
    otherKey,
    { kind: "conflict", reason: "key-mismatch" }
  ],
  [
    "a complete record that only the fingerprint finds",
    null,
    complete,
    { kind: "replay", response }
  ],
  [
    "a record in progress that only the fingerprint finds",
    null,
    processing,
    { kind: "conflict", reason: "in-progress" }
  ]
]) {
  test(`classifyLookup - ${name}`, (t) => {
    t.strictSame(
      classifyLookup({ byKey, byFingerprint }, "key", "fp"),
      expected
    );
    t.end();
  });
}

// reconcileLookup tests
test("reconcileLookup - promotes matching byFingerprint to byKey when byKey is missing", (t) => {
  const byFingerprint = {
    key: "key-1",
    fingerprint: "fp-1",
    status: "processing",
    expiresAt: Date.now() + 1000
  };
  const lookup = { byKey: null, byFingerprint };
  const result = reconcileLookup(lookup, "key-1");
  t.equal(
    result.byKey,
    byFingerprint,
    "byKey should be the fingerprint record"
  );
  t.equal(result.byFingerprint, byFingerprint, "byFingerprint unchanged");
  t.end();
});

test("reconcileLookup - leaves lookup unchanged when byKey is present", (t) => {
  const byKey = { key: "key-1", fingerprint: "fp-1", status: "complete" };
  const byFingerprint = {
    key: "key-1",
    fingerprint: "fp-1",
    status: "complete"
  };
  const lookup = { byKey, byFingerprint };
  const result = reconcileLookup(lookup, "key-1");
  t.equal(result.byKey, byKey, "byKey unchanged");
  t.equal(result.byFingerprint, byFingerprint, "byFingerprint unchanged");
  t.end();
});

test("reconcileLookup - leaves lookup unchanged when fingerprint record has a different key", (t) => {
  const byFingerprint = {
    key: "other-key",
    fingerprint: "fp-1",
    status: "complete"
  };
  const lookup = { byKey: null, byFingerprint };
  const result = reconcileLookup(lookup, "key-1");
  t.equal(result.byKey, null, "byKey stays null");
  t.equal(result.byFingerprint, byFingerprint, "byFingerprint unchanged");
  t.end();
});

test("reconcileLookup - leaves lookup unchanged when byFingerprint is missing", (t) => {
  const lookup = { byKey: null, byFingerprint: null };
  const result = reconcileLookup(lookup, "key-1");
  t.equal(result.byKey, null, "byKey stays null");
  t.equal(result.byFingerprint, null, "byFingerprint stays null");
  t.end();
});

// shouldProcessRequest tests
test("shouldProcessRequest - returns true for POST", (t) => {
  t.equal(shouldProcessRequest("POST"), true);
  t.end();
});

test("shouldProcessRequest - returns true for PATCH", (t) => {
  t.equal(shouldProcessRequest("PATCH"), true);
  t.end();
});

test("shouldProcessRequest - returns false for GET", (t) => {
  t.equal(shouldProcessRequest("GET"), false);
  t.end();
});

test("shouldProcessRequest - returns false for PUT", (t) => {
  t.equal(shouldProcessRequest("PUT"), false);
  t.end();
});

// getCachedResponse tests
test("getCachedResponse - returns cached response when complete", (t) => {
  const cached = { status: 200, body: "{}" };
  const lookup = {
    byKey: { status: "complete", response: cached },
    byFingerprint: null
  };
  t.equal(getCachedResponse(lookup), cached);
  t.end();
});

test("getCachedResponse - returns null when the key has no record", (t) => {
  t.equal(getCachedResponse({ byKey: null, byFingerprint: null }), null);
  t.end();
});

test("getCachedResponse - returns null when not complete", (t) => {
  const lookup = {
    byKey: { status: "processing" },
    byFingerprint: null
  };
  t.equal(getCachedResponse(lookup), null);
  t.end();
});

test("getCachedResponse - returns null when no response", (t) => {
  const lookup = {
    byKey: { status: "complete" },
    byFingerprint: null
  };
  t.equal(getCachedResponse(lookup), null);
  t.end();
});

test("validateIdempotencyOptions - accepts a store without close, which only the application calls", (t) => {
  const store = {
    lookup: async () => ({ byKey: null, byFingerprint: null }),
    startProcessing: async () => {},
    complete: async () => {}
  };
  t.doesNotThrow(() => validateIdempotencyOptions({ store }));
  t.end();
});
