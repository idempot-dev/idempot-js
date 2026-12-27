import assert from "node:assert/strict";
import { test } from "tap";
import * as fc from "fast-check";
import { validateIdempotencyOptions } from "@idempot/core";

const { MIN_SAFE_INTEGER, MAX_SAFE_INTEGER } = Number;

/**
 * Invalid values for an option, and the exact message that each of them causes.
 * @typedef {{name: string, values: fc.Arbitrary<unknown>, message: string}} Fault
 */

/**
 * The limits and messages in the tables below are literal on purpose: a value
 * from the source would hide a mistake in the source.
 * @typedef {{valid: fc.Arbitrary<unknown>, faults: Fault[]}} Option
 */

// The generators select a limit as often as all other values together. With
// fc.integer() alone, a run almost never reaches an upper limit.
const integerFrom = (min, max) =>
  fc.oneof(fc.constantFrom(min, max), fc.integer({ min, max }));
const integerBelow = (limit) => integerFrom(MIN_SAFE_INTEGER, limit - 1);
const integerAbove = (limit) => integerFrom(limit + 1, MAX_SAFE_INTEGER);

const unsafeInteger = fc
  .tuple(
    fc.constantFrom(1, -1),
    fc.oneof(
      fc.constant(MAX_SAFE_INTEGER + 1),
      fc.double({
        min: MAX_SAFE_INTEGER + 1,
        noDefaultInfinity: true,
        noNaN: true
      })
    )
  )
  .map(([sign, value]) => sign * value);

/** Any value for which `isValid` is false, without `null` and `undefined` */
const anythingExcept = (isValid) =>
  fc
    .anything()
    .filter(
      (value) => value !== null && value !== undefined && !isValid(value)
    );

const notAnObject = fc.oneof(
  fc.string(),
  fc.double(),
  fc.boolean(),
  fc.bigInt(),
  fc.func(fc.anything()),
  fc.array(fc.anything())
);

const nullFault = (path) => ({
  name: "null",
  values: fc.constant(null),
  message: `${path} cannot be null`
});

/**
 * An option without `tooLow` or `tooHigh` has no limit on that side.
 * @returns {Option}
 */
const integerOption = (
  path,
  { min = MIN_SAFE_INTEGER, tooLow, max = MAX_SAFE_INTEGER, tooHigh }
) => ({
  valid: integerFrom(min, max),
  faults: [
    nullFault(path),
    {
      name: "not a number",
      values: anythingExcept((value) => typeof value === "number"),
      message: `${path} must be a number`
    },
    {
      name: "not an integer",
      values: fc.double({ noInteger: true }),
      message: `${path} must be an integer`
    },
    {
      name: "not a safe integer",
      values: unsafeInteger,
      message: `${path} must be a safe integer`
    },
    ...(tooLow
      ? [{ name: "too low", values: integerBelow(min), message: tooLow }]
      : []),
    ...(tooHigh
      ? [{ name: "too high", values: integerAbove(max), message: tooHigh }]
      : [])
  ]
});

/**
 * Makes objects in which each option is valid, `undefined` or absent.
 * @param {Record<string, Option>} options
 */
const validValuesOf = (options) =>
  fc.record(
    Object.fromEntries(
      Object.entries(options).map(([name, { valid }]) => [
        name,
        fc.option(valid, { nil: undefined })
      ])
    ),
    { requiredKeys: [] }
  );

/** @type {Record<string, Option>} */
const RESILIENCE_OPTIONS = {
  timeoutMs: integerOption("resilience.timeoutMs", {
    min: 1,
    tooLow: "resilience.timeoutMs must be greater than 0"
  }),
  maxRetries: integerOption("resilience.maxRetries", {
    min: 0,
    tooLow: "resilience.maxRetries must be greater than or equal to 0"
  }),
  retryDelayMs: integerOption("resilience.retryDelayMs", {
    min: 0,
    tooLow: "resilience.retryDelayMs must be greater than or equal to 0"
  }),
  errorThresholdPercentage: integerOption(
    "resilience.errorThresholdPercentage",
    {
      min: 0,
      tooLow: "resilience.errorThresholdPercentage must be between 0 and 100",
      max: 100,
      tooHigh: "resilience.errorThresholdPercentage must be between 0 and 100"
    }
  ),
  resetTimeoutMs: integerOption("resilience.resetTimeoutMs", {
    min: 1,
    tooLow: "resilience.resetTimeoutMs must be greater than 0"
  }),
  volumeThreshold: integerOption("resilience.volumeThreshold", {
    min: 1,
    tooLow: "resilience.volumeThreshold must be greater than 0"
  })
};

const STORE = {
  lookup: async () => ({ byKey: null, byFingerprint: null }),
  startProcessing: async () => {},
  complete: async () => {},
  close: async () => {}
};

const excludeFields = fc.array(
  fc.oneof(
    fc.string().filter((field) => field !== "$."),
    fc.constantFrom("$.a", null, undefined)
  )
);

/** Puts an entry at any position between valid entries */
const excludeFieldsWith = (entry) =>
  fc
    .tuple(excludeFields, entry, excludeFields)
    .map(([before, value, after]) => [...before, value, ...after]);

/** @type {Record<string, Option>} */
const OPTIONS = {
  required: {
    valid: fc.boolean(),
    faults: [
      nullFault("required"),
      {
        name: "not a boolean",
        values: anythingExcept((value) => typeof value === "boolean"),
        message: "required must be a boolean"
      }
    ]
  },
  ttlMs: integerOption("ttlMs", {
    min: 1,
    tooLow: "ttlMs must be greater than 0",
    max: 31536000000,
    tooHigh: "ttlMs must be less than or equal to 1 year (31536000000ms)"
  }),
  lockTtlMs: integerOption("lockTtlMs", {
    min: 1,
    tooLow: "lockTtlMs must be greater than 0",
    max: 31536000000,
    tooHigh: "lockTtlMs must be less than or equal to 1 year (31536000000ms)"
  }),
  excludeFields: {
    valid: excludeFields,
    faults: [
      nullFault("excludeFields"),
      {
        name: "not an array",
        values: anythingExcept(Array.isArray),
        message: "excludeFields must be an array"
      },
      {
        name: "an entry that is not a string",
        values: excludeFieldsWith(
          anythingExcept((value) => typeof value === "string")
        ),
        message: "excludeFields must contain only strings"
      },
      {
        name: "a JSONPath without a field",
        values: excludeFieldsWith(fc.constant("$.")),
        message: "Invalid JSONPath: $."
      }
    ]
  },
  store: {
    valid: fc.constant(STORE),
    faults: [
      nullFault("store"),
      {
        name: "not an object",
        values: notAnObject,
        message: "store must be an object"
      },
      ...["lookup", "startProcessing", "complete"].map((method) => ({
        name: `no ${method} method`,
        // fc.anything() makes no functions.
        values: fc.anything().map((value) => ({ ...STORE, [method]: value })),
        message: `store must have a ${method} method`
      }))
    ]
  },
  minKeyLength: integerOption("minKeyLength", {
    min: 21,
    tooLow: "minKeyLength must be at least 21 (nanoid default)",
    max: 255,
    tooHigh: "minKeyLength must be at most 255"
  }),
  maxKeyLength: integerOption("maxKeyLength", {
    min: 21,
    tooLow: "maxKeyLength must be at least 21",
    max: 255,
    tooHigh: "maxKeyLength must be at most 255"
  }),
  retryAfterMs: {
    valid: fc.oneof(fc.constant(false), integerFrom(1, MAX_SAFE_INTEGER)),
    faults: [
      nullFault("retryAfterMs"),
      {
        name: "not a number or false",
        values: anythingExcept(
          (value) => typeof value === "number" || value === false
        ),
        message: "retryAfterMs must be a number"
      },
      {
        name: "not an integer",
        values: fc.double({ noInteger: true }),
        message: "retryAfterMs must be an integer"
      },
      {
        name: "too low",
        values: integerBelow(1),
        message: "retryAfterMs must be greater than 0, or false"
      }
    ]
  },
  scope: {
    valid: fc.constant(() => "user"),
    faults: [
      nullFault("scope"),
      {
        name: "not a function",
        values: anythingExcept((value) => typeof value === "function"),
        message: "scope must be a function"
      }
    ]
  },
  errorFormatter: {
    valid: fc.func(fc.anything()),
    faults: [
      nullFault("errorFormatter"),
      {
        name: "not a function",
        values: anythingExcept((value) => typeof value === "function"),
        message: "errorFormatter must be a function"
      }
    ]
  },
  resilience: {
    valid: validValuesOf(RESILIENCE_OPTIONS),
    faults: [
      nullFault("resilience"),
      {
        name: "not an object",
        values: notAnObject,
        message: "resilience must be an object"
      }
    ]
  }
};

const validConfig = validValuesOf(OPTIONS).map((config) =>
  config.maxKeyLength < config.minKeyLength
    ? { ...config, maxKeyLength: config.minKeyLength }
    : config
);

// The computed keys are necessary: an assignment to `__proto__` adds no key.
const withOption = (config, name, value) => ({ ...config, [name]: value });
const withResilienceOption = (config, name, value) => ({
  ...config,
  resilience: { ...config.resilience, [name]: value }
});

const unknownNameFor = (options) =>
  fc.string().filter((name) => !Object.hasOwn(options, name));

const assertRejects = (options, message) =>
  assert.throws(() => validateIdempotencyOptions(options), { message });

test("validateIdempotencyOptions - accepts each valid configuration", (t) => {
  fc.assert(fc.property(validConfig, validateIdempotencyOptions), {
    numRuns: 1000
  });
  t.pass("no valid configuration was rejected");
  t.end();
});

for (const [prefix, options, setOption] of [
  ["", OPTIONS, withOption],
  ["resilience.", RESILIENCE_OPTIONS, withResilienceOption]
]) {
  for (const [name, { faults }] of Object.entries(options)) {
    for (const fault of faults) {
      test(`validateIdempotencyOptions - rejects ${prefix}${name}: ${fault.name}`, (t) => {
        fc.assert(
          fc.property(validConfig, fault.values, (config, value) =>
            assertRejects(setOption(config, name, value), fault.message)
          )
        );
        t.pass(fault.message);
        t.end();
      });
    }
  }
}

test("validateIdempotencyOptions - rejects an unknown option", (t) => {
  fc.assert(
    fc.property(
      validConfig,
      unknownNameFor(OPTIONS),
      fc.anything(),
      (config, name, value) =>
        assertRejects(
          withOption(config, name, value),
          `Unknown option: ${name}`
        )
    )
  );
  t.pass("each unknown option was rejected");
  t.end();
});

test("validateIdempotencyOptions - rejects an unknown resilience option", (t) => {
  fc.assert(
    fc.property(
      validConfig,
      unknownNameFor(RESILIENCE_OPTIONS),
      fc.anything(),
      (config, name, value) =>
        assertRejects(
          withResilienceOption(config, name, value),
          `Unknown option: resilience.${name}`
        )
    ),
    { examples: [[{}, "timeoutMS", undefined]] }
  );
  t.pass("each unknown resilience option was rejected");
  t.end();
});

test("validateIdempotencyOptions - rejects a maxKeyLength below minKeyLength", (t) => {
  const lengths = integerFrom(22, 255).chain((min) =>
    fc.tuple(fc.constant(min), integerFrom(21, min - 1))
  );
  fc.assert(
    fc.property(validConfig, lengths, (config, [minKeyLength, maxKeyLength]) =>
      assertRejects(
        { ...config, minKeyLength, maxKeyLength },
        "maxKeyLength must be greater than or equal to minKeyLength"
      )
    )
  );
  t.pass("each pair in the wrong order was rejected");
  t.end();
});

test("validateIdempotencyOptions - rejects a maxKeyLength of 20 with the default minKeyLength", (t) => {
  t.throws(
    () => validateIdempotencyOptions({ minKeyLength: 21, maxKeyLength: 20 }),
    { message: "maxKeyLength must be at least 21" }
  );
  t.end();
});

test("validateIdempotencyOptions - rejects options that are not an object", (t) => {
  fc.assert(
    fc.property(notAnObject, (options) =>
      assertRejects(options, "options must be an object")
    )
  );
  t.throws(() => validateIdempotencyOptions(null), {
    message: "options cannot be null"
  });
  t.end();
});

test("validateIdempotencyOptions - accepts no options", (t) => {
  t.doesNotThrow(() => validateIdempotencyOptions());
  t.doesNotThrow(() => validateIdempotencyOptions(undefined));
  t.doesNotThrow(() => validateIdempotencyOptions({}));
  t.end();
});
