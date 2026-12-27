import assert from "node:assert/strict";
import { test } from "tap";
import * as fc from "fast-check";
import { generateFingerprint, IdempotencyKeyExistsError } from "@idempot/core";
import { createRequestFlow } from "@idempot/core/request-flow";
import { createRecordingStore } from "./replay-test-stores.js";

const KEYS = ["a", "b", "c"].map((letter) => letter.repeat(21));
const [KEY, OTHER_KEY] = KEYS;
const BODIES = ['{"n":1}', '{"n":2}', "not JSON"];
const [BODY] = BODIES;
const FINGERPRINT = await generateFingerprint(BODY);

// One attempt, so that a failed lookup needs no delay. The long timeout keeps a
// slow machine from causing a failure.
const RESILIENCE = { maxRetries: 1, timeoutMs: 60_000 };

const createFlow = (options) =>
  createRequestFlow({ resilience: RESILIENCE, ...options });

const request = ({
  method = "POST",
  url = "/orders",
  source = {},
  key = KEY,
  body = BODY
} = {}) => ({
  method,
  url,
  source,
  getHeader: (name) => (name === "idempotency-key" ? key : undefined),
  readBody: () => body
});

const response = (text) => ({
  status: 201,
  headers: {},
  body: Buffer.from(text)
});

/**
 * Makes a store that follows the rules in `src/store/interface.js`.
 * @param {() => Promise<unknown>} [waitForTurn] - Delays each operation. The
 *   operation itself is atomic.
 */
function createMemoryStore(waitForTurn = async () => {}) {
  const records = new Map();
  return {
    async lookup(key, fingerprint) {
      await waitForTurn();
      return {
        byKey: records.get(key) ?? null,
        byFingerprint:
          [...records.values()].find(
            (record) => record.fingerprint === fingerprint
          ) ?? null
      };
    },
    async startProcessing(key, fingerprint) {
      await waitForTurn();
      if (records.has(key)) {
        throw new IdempotencyKeyExistsError("duplicate key");
      }
      records.set(key, { key, fingerprint, status: "processing" });
    },
    async complete(key, saved) {
      await waitForTurn();
      records.set(key, {
        ...records.get(key),
        status: "complete",
        response: saved
      });
    }
  };
}

// Literal on purpose: a value from the source would hide a mistake there.
const REFUSALS = {
  "Idempotency-Key is missing": "missing key",
  "Invalid Idempotency-Key": "invalid key",
  "A request is outstanding for this Idempotency-Key": "in progress",
  "Idempotency-Key is already used": "different payload",
  "Fingerprint conflict": "different key",
  "Request scope is unavailable": "scope unavailable",
  "Service temporarily unavailable": "store unavailable"
};
const STATUSES = {
  "missing key": 400,
  "invalid key": 400,
  "in progress": 409,
  "different payload": 422,
  "different key": 409,
  "scope unavailable": 503,
  "store unavailable": 503
};

/**
 * A short name for an outcome: "pass", "run", "replay: <body>", or the reason
 * of a problem
 */
function describe(outcome) {
  if (outcome.kind === "replay") {
    return `replay: ${outcome.response.text}`;
  }
  if (outcome.kind !== "problem") {
    return outcome.kind;
  }
  const reason = REFUSALS[outcome.body.title];
  assert.equal(outcome.status, STATUSES[reason]);
  assert.equal(outcome.body.status, outcome.status);
  return reason;
}

const check = (property, numRuns = 1000) => fc.assert(property, { numRuns });

const lengthLimits = fc
  .tuple(fc.integer({ min: 21, max: 255 }), fc.integer({ min: 21, max: 255 }))
  .map((lengths) => lengths.sort((a, b) => a - b));

/** Key length limits, and a key that is often at a limit */
const limitsAndKey = lengthLimits.chain(([minKeyLength, maxKeyLength]) =>
  fc.record({
    minKeyLength: fc.constant(minKeyLength),
    maxKeyLength: fc.constant(maxKeyLength),
    key: fc.option(
      fc
        .tuple(
          fc.oneof(
            fc.constantFrom(
              0,
              minKeyLength - 1,
              minKeyLength,
              maxKeyLength,
              maxKeyLength + 1
            ),
            fc.integer({ min: minKeyLength, max: maxKeyLength })
          ),
          fc.option(fc.nat())
        )
        .map(([length, comma]) =>
          Array.from({ length }, (_, i) =>
            comma !== null && i === comma % length ? "," : "k"
          ).join("")
        ),
      { nil: undefined }
    )
  })
);

test("property: only a request with a valid key gets to the body and the store", () =>
  check(
    fc.asyncProperty(
      fc.constantFrom("GET", "HEAD", "PUT", "DELETE", "POST", "PATCH"),
      fc.boolean(),
      limitsAndKey,
      async (method, required, { key, ...limits }) => {
        const { store, calls } = createRecordingStore();
        const { begin } = createFlow({ store, required, ...limits });
        let reads = 0;
        const result = begin({
          ...request({ method }),
          getHeader: (name) => (name === "idempotency-key" ? key : undefined),
          readBody: () => {
            reads++;
            return BODY;
          }
        });

        let expected = "run";
        if (!["POST", "PATCH"].includes(method)) {
          expected = "pass";
        } else if (key === undefined) {
          expected = required ? "missing key" : "pass";
        } else if (
          key.length < limits.minKeyLength ||
          key.length > limits.maxKeyLength ||
          key.includes(",")
        ) {
          expected = "invalid key";
        }
        const isClaim = expected === "run";
        assert.equal(result instanceof Promise, isClaim);
        assert.equal(describe(await result), expected);
        assert.equal(reads, isClaim ? 1 : 0);
        assert.deepEqual(
          calls.map(([name]) => name),
          isClaim ? ["lookup", "lookup", "startProcessing"] : []
        );
      }
    )
  ));

const requestFields = fc.record({
  key: fc.constantFrom(...KEYS),
  body: fc.constantFrom(...BODIES)
});

/** A request, or the end of the handler that runs for a key */
const event = fc.oneof(
  requestFields.map((fields) => ({ name: "request", ...fields })),
  fc.record({ name: fc.constant("complete"), key: fc.constantFrom(...KEYS) })
);

test("property: the handler runs one time for each key and each payload", () =>
  check(
    fc.asyncProperty(fc.array(event, { maxLength: 15 }), async (events) => {
      const { begin } = createFlow({ store: createMemoryStore() });
      /** The requests that ran, by key */
      const runs = new Map();

      for (const { name, key, body } of events) {
        const run = runs.get(key);
        if (name === "complete") {
          if (run && !run.saved) {
            run.saved = `response ${runs.size} to ${key}`;
            await run.complete(response(run.saved));
          }
          continue;
        }

        let expected = "run";
        if (run) {
          if (run.body !== body) {
            expected = "different payload";
          } else {
            expected = run.saved ? `replay: ${run.saved}` : "in progress";
          }
        } else if ([...runs.values()].some((other) => other.body === body)) {
          expected = "different key";
        }
        const outcome = await begin(request({ key, body }));
        assert.equal(describe(outcome), expected);
        if (outcome.kind === "run") {
          runs.set(key, { body, complete: outcome.complete });
        }
      }
    })
  ));

test("property: one of many simultaneous requests runs, and a retry gets its response", () =>
  check(
    fc.asyncProperty(
      fc.scheduler(),
      fc.array(
        fc.record({
          body: fc.constantFrom(...BODIES),
          server: fc.constantFrom(0, 1)
        }),
        { minLength: 2, maxLength: 5 }
      ),
      async (scheduler, clients) => {
        const store = createMemoryStore(() =>
          scheduler.schedule(Promise.resolve())
        );
        // Requests to one server also share the claims that are in flight.
        const servers = [createFlow({ store }), createFlow({ store })];
        const send = ({ body, server }) =>
          servers[server].begin(request({ body }));

        const outcomes = await scheduler.waitFor(
          Promise.all(
            clients.map(async (client) => {
              const outcome = await send(client);
              if (outcome.kind === "run") {
                await outcome.complete(response(client.body));
              }
              return describe(outcome);
            })
          )
        );

        const winners = clients.filter((_, i) => outcomes[i] === "run");
        assert.equal(winners.length, 1);
        const [winner] = winners;
        const finalOutcome = ({ body }) =>
          body === winner.body ? `replay: ${body}` : "different payload";
        clients.forEach((client, i) => {
          assert.ok(
            client === winner ||
              ["in progress", finalOutcome(client)].includes(outcomes[i]),
            outcomes[i]
          );
        });
        for (const client of clients) {
          assert.equal(
            describe(await scheduler.waitFor(send(client))),
            finalOutcome(client)
          );
        }
      }
    ),
    200
  ));

const recordFor = (key, fingerprint) =>
  fc.record({
    key,
    fingerprint,
    status: fc.constantFrom("processing", "complete", "unknown"),
    response: fc.constantFrom(undefined, {
      status: 201,
      headers: {},
      body: "saved"
    })
  });

/** Includes the results of a store that reads the two records separately */
const lookupResult = fc.record({
  byKey: fc.option(
    recordFor(fc.constant(KEY), fc.constantFrom(FINGERPRINT, "other"))
  ),
  byFingerprint: fc.option(
    recordFor(fc.constantFrom(KEY, OTHER_KEY), fc.constant(FINGERPRINT))
  )
});

/** The outcome that the records require, or undefined if there is none */
function outcomeOf({ byKey, byFingerprint }) {
  const record = byKey ?? (byFingerprint?.key === KEY ? byFingerprint : null);
  if (record && record.fingerprint !== FINGERPRINT) {
    return "different payload";
  }
  if (record?.status === "processing") {
    return "in progress";
  }
  if (byFingerprint?.key === OTHER_KEY) {
    return "different key";
  }
  return record?.status === "complete" && record.response
    ? "replay: saved"
    : undefined;
}

const FAILED = "failed";
const orFailure = (result) =>
  fc.oneof({ weight: 4, arbitrary: result }, fc.constant(FAILED));

test("property: the handler runs only after a claim, for each result of the store", async (t) => {
  t.capture(console, "error");
  t.capture(console, "warn");
  await check(
    fc.asyncProperty(
      orFailure(lookupResult),
      orFailure(fc.constantFrom("claimed", "lost")),
      orFailure(lookupResult),
      async (firstLookup, claim, secondLookup) => {
        const calls = [];
        const lookups = [firstLookup, secondLookup];
        const { begin } = createFlow({
          store: {
            async lookup(key, fingerprint) {
              if (key === KEY) {
                return { byKey: null, byFingerprint: null };
              }
              calls.push("lookup");
              const result = lookups.shift();
              if (result === FAILED) {
                throw new Error("lookup failed");
              }
              // The records with the identity that the store gets
              const identified = (record) =>
                record && {
                  ...record,
                  key: record.key === KEY ? key : record.key,
                  fingerprint:
                    record.fingerprint === FINGERPRINT
                      ? fingerprint
                      : record.fingerprint
                };
              return {
                byKey: identified(result.byKey),
                byFingerprint: identified(result.byFingerprint)
              };
            },
            async startProcessing() {
              calls.push("claim");
              if (claim === FAILED) {
                throw new Error("claim failed");
              }
              if (claim === "lost") {
                throw new IdempotencyKeyExistsError("duplicate key");
              }
            },
            async complete() {}
          }
        });

        const after = (lookup, otherwise) =>
          lookup === FAILED
            ? "store unavailable"
            : (outcomeOf(lookup) ?? otherwise);
        const afterClaim = {
          claimed: "run",
          lost: after(secondLookup, "in progress"),
          [FAILED]: "store unavailable"
        }[claim];
        const needsClaim = after(firstLookup) === undefined;

        assert.equal(
          describe(await begin(request())),
          after(firstLookup, afterClaim)
        );
        assert.deepEqual(calls, [
          "lookup",
          ...(needsClaim ? ["claim"] : []),
          ...(needsClaim && claim === "lost" ? ["lookup"] : [])
        ]);
      }
    )
  );
});

const anyValue = fc.anything({
  withBigInt: true,
  withDate: true,
  withMap: true,
  withNullPrototype: true,
  withSparseArray: true,
  withTypedArray: true
});

/** Code can throw any value, also an object that a log cannot read */
const thrownValue = fc.oneof(
  fc.string().map((message) => new Error(message)),
  anyValue,
  fc.constantFrom("message", "stack", "code", "cause").map((field) =>
    Object.defineProperty(new Error("failed"), field, {
      get() {
        throw new Error("unreadable");
      }
    })
  )
);

/** The JSON of the value, or undefined if JSON cannot contain it */
function toJson(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return undefined;
  }
}

test("property: each result of the errorFormatter gives a problem that JSON can contain", async (t) => {
  t.capture(console, "error");
  await check(
    fc.property(
      anyValue,
      fc.option(fc.record({ reason: thrownValue })),
      (value, failure) => {
        const { begin } = createFlow({
          store: createRecordingStore().store,
          errorFormatter: () => {
            if (failure) {
              throw failure.reason;
            }
            return value;
          }
        });
        const { kind, status, headers, body } = begin({
          ...request(),
          getHeader: () => undefined
        });

        assert.equal(kind, "problem");
        assert.equal(status, 400);
        const json = failure ? undefined : toJson(value);
        if (json === undefined) {
          assert.equal(body.title, "Idempotency-Key is missing");
          assert.match(headers["Content-Type"], /^application\/problem\+json;/);
        } else {
          // The adapters send a string as it is.
          assert.equal(
            typeof body === "string" ? body : JSON.stringify(body),
            JSON.stringify(JSON.parse(json))
          );
          assert.match(headers["Content-Type"], /^application\/json;/);
        }
      }
    )
  );
});

test("property: complete never rejects", async (t) => {
  t.capture(console, "error");
  await check(
    fc.asyncProperty(
      fc.record({ status: anyValue, headers: anyValue, body: anyValue }),
      fc.option(fc.record({ reason: thrownValue })),
      async (sent, failure) => {
        const { store } = createRecordingStore();
        const { begin } = createFlow({
          store: {
            ...store,
            async complete() {
              if (failure) {
                throw failure.reason;
              }
            }
          }
        });
        const { complete } = await begin(request());

        assert.equal(await complete(sent), undefined);
      }
    )
  );
});

const operationEvent = fc.oneof(
  {
    weight: 3,
    arbitrary: fc.record({
      name: fc.constant("request"),
      method: fc.constantFrom("POST", "PATCH"),
      path: fc.constantFrom("/a", "/b"),
      query: fc.constantFrom("", "?n=1"),
      owner: fc.constantFrom(undefined, "user-1", "user-2"),
      key: fc.constantFrom(KEY, OTHER_KEY),
      body: fc.constantFrom(...BODIES.slice(0, 2))
    })
  },
  {
    weight: 1,
    arbitrary: fc.record({ name: fc.constant("complete"), run: fc.nat() })
  }
);

test("property: a request gets a response only from its own method, path, owner and key", () =>
  check(
    fc.asyncProperty(
      fc.array(operationEvent, { minLength: 2, maxLength: 30 }),
      async (events) => {
        const { begin } = createFlow({
          store: createMemoryStore(),
          scope: ({ owner }) => owner
        });
        const runs = [];

        for (const event of events) {
          if (event.name === "complete") {
            const run = runs[event.run % runs.length];
            if (run && !run.saved) {
              run.saved = `response ${runs.indexOf(run)}`;
              await run.complete(response(run.saved));
            }
            continue;
          }

          const { method, path, query, owner, key, body } = event;
          const sameScope = runs.filter(
            (run) =>
              run.method === method && run.path === path && run.owner === owner
          );
          const hasSamePayload = (run) =>
            run.query === query && run.body === body;
          const earlier = sameScope.find((run) => run.key === key);
          let expected = "run";
          if (earlier && !hasSamePayload(earlier)) {
            expected = "different payload";
          } else if (earlier) {
            expected = earlier.saved
              ? `replay: ${earlier.saved}`
              : "in progress";
          } else if (sameScope.some(hasSamePayload)) {
            expected = "different key";
          }

          const outcome = await begin(
            request({ method, url: path + query, source: { owner }, key, body })
          );
          assert.equal(describe(outcome), expected);
          if (outcome.kind === "run") {
            runs.push({ ...event, complete: outcome.complete });
          }
        }
      }
    )
  ));

test("property: a record from an earlier version applies by the earlier rules, but only for its key", async (t) => {
  t.capture(console, "error");
  t.capture(console, "warn");
  await check(
    fc.asyncProperty(
      orFailure(lookupResult),
      orFailure(fc.constantFrom("claimed", "lost")),
      orFailure(lookupResult),
      fc.boolean(),
      async (firstLookup, claim, secondLookup, hasNewRecordWithOtherKey) => {
        let earlierRecords = firstLookup;
        let claimedKey;
        const { begin } = createFlow({
          store: {
            async lookup(key, fingerprint) {
              if (key !== KEY) {
                return {
                  byKey: null,
                  byFingerprint: hasNewRecordWithOtherKey
                    ? { key: "other", fingerprint, status: "processing" }
                    : null
                };
              }
              if (earlierRecords === FAILED) {
                throw new Error("lookup failed");
              }
              return earlierRecords;
            },
            async startProcessing(key) {
              claimedKey = key;
              earlierRecords = secondLookup;
              if (claim === FAILED) {
                throw new Error("claim failed");
              }
              if (claim === "lost") {
                throw new IdempotencyKeyExistsError("duplicate key");
              }
            },
            async complete() {}
          }
        });

        const after = (lookup, otherwise) => {
          if (lookup === FAILED) {
            return "store unavailable";
          }
          const { byKey, byFingerprint } = lookup;
          const ownRecord = byFingerprint?.key === KEY ? byFingerprint : null;
          if (byKey || ownRecord) {
            return (
              outcomeOf({ byKey, byFingerprint: ownRecord }) ?? "in progress"
            );
          }
          return hasNewRecordWithOtherKey ? "different key" : otherwise;
        };
        const afterClaim = {
          claimed: "run",
          lost: after(secondLookup, "in progress"),
          [FAILED]: "store unavailable"
        }[claim];
        const needsClaim = after(firstLookup) === undefined;

        assert.equal(
          describe(await begin(request())),
          after(firstLookup, afterClaim)
        );
        assert.equal(claimedKey !== undefined, needsClaim);
        assert.notEqual(claimedKey, KEY);
      }
    )
  );
});

test("property: scope gives a valid owner, or the request does not use the store", async (t) => {
  t.capture(console, "error");
  await check(
    fc.asyncProperty(
      fc.constantFrom("returns", "throws", "resolves", "rejects"),
      fc.oneof(
        fc.constant(undefined),
        fc.string(),
        fc.integer(),
        fc.double(),
        thrownValue
      ),
      async (behavior, value) => {
        const { store, calls } = createRecordingStore();
        let reads = 0;
        const { begin } = createFlow({
          store,
          scope: () => {
            if (behavior === "throws") {
              throw value;
            }
            return {
              returns: () => value,
              resolves: async () => value,
              rejects: () => Promise.reject(value)
            }[behavior]();
          }
        });

        const outcome = await begin({
          ...request(),
          readBody: () => {
            reads++;
            return BODY;
          }
        });

        const isOwner =
          behavior === "returns" &&
          (value === undefined ||
            (typeof value === "string" && value !== "") ||
            Number.isSafeInteger(value));
        assert.equal(describe(outcome), isOwner ? "run" : "scope unavailable");
        assert.equal(calls.length > 0, isOwner);
        assert.equal(reads, isOwner ? 1 : 0);
      }
    )
  );
  // An unhandled rejection fails the test in the next turn.
  await new Promise((resolve) => setImmediate(resolve));
});
