import { test } from "tap";
import {
  formatAsMarkdown,
  generateFingerprint,
  IdempotencyKeyExistsError
} from "@idempot/core";
import { createRequestFlow } from "@idempot/core/request-flow";
import { identifyRequest } from "../src/request-identity.js";
import { createRaceStubStore } from "./race-store-helper.js";
import { createRecordingStore } from "./replay-test-stores.js";

const KEY = "request-flow-key-1234567";
const BODY = '{"foo":"bar"}';
const FINGERPRINT = await generateFingerprint(BODY);
const SPEC_URL =
  "https://datatracker.ietf.org/doc/html/draft-ietf-httpapi-idempotency-key-header-07";
const NO_RECORDS = { byKey: null, byFingerprint: null };
const RESPONSE = {
  status: 201,
  headers: { "content-type": "text/plain" },
  body: Buffer.from("created")
};

const PROBLEMS = {
  missingKey: {
    type: `${SPEC_URL}#section-2.1`,
    title: "Idempotency-Key is missing",
    detail:
      "This operation is idempotent and it requires correct usage of Idempotency Key.",
    status: 400,
    retryable: false
  },
  invalidKey: {
    type: `${SPEC_URL}#section-2.1`,
    title: "Invalid Idempotency-Key",
    detail: "Idempotency-Key must be between 21-255 characters",
    status: 400,
    retryable: false,
    idempotency_key: "short"
  },
  inProgress: {
    type: `${SPEC_URL}#section-2.6`,
    title: "A request is outstanding for this Idempotency-Key",
    detail: "A request with this idempotency key is already being processed",
    status: 409,
    retryable: true,
    idempotency_key: KEY
  },
  differentPayload: {
    type: `${SPEC_URL}#section-2.2`,
    title: "Idempotency-Key is already used",
    detail: "Idempotency key reused with different request payload",
    status: 422,
    retryable: false,
    idempotency_key: KEY
  },
  differentKey: {
    type: `${SPEC_URL}#section-2.2`,
    title: "Fingerprint conflict",
    detail:
      "This request was already processed with a different idempotency key",
    status: 409,
    retryable: false,
    idempotency_key: KEY
  },
  nestedTooDeeply: {
    type: "https://js.idempot.dev/problems#body-nested-too-deeply",
    title: "Request body is nested too deeply",
    detail:
      "The request body has too many nested levels. Send a body with fewer levels.",
    status: 400,
    retryable: false,
    idempotency_key: KEY
  },
  scopeUnavailable: {
    type: "https://js.idempot.dev/problems#scope-unavailable",
    title: "Request scope is unavailable",
    detail:
      "The server cannot find the scope of the idempotency key. Please retry.",
    status: 503,
    retryable: true
  },
  storeUnavailable: {
    type: "https://js.idempot.dev/problems#store-unavailable",
    title: "Service temporarily unavailable",
    detail: "The idempotency store is temporarily unavailable. Please retry.",
    status: 503,
    retryable: true
  }
};

const record = (fields) => ({
  byKey: { key: KEY, fingerprint: FINGERPRINT, ...fields },
  byFingerprint: null
});
const COMPLETE_RECORD = record({
  status: "complete",
  response: {
    status: 201,
    headers: {
      "content-type": "text/plain",
      "x-idempotent-body-encoding": "utf8"
    },
    body: "created"
  }
});

/** A completed request with the same key, that must not be replayed. */
const DIFFERENT_PAYLOAD_RECORD = record({
  ...COMPLETE_RECORD.byKey,
  fingerprint: "other"
});

/** Make a store that gives these results of `lookup`, in this order. */
function storeWithLookups(...lookups) {
  const { store, calls } = createRecordingStore();
  store.lookup = async (...args) => {
    calls.push(["lookup", ...args]);
    return lookups.shift();
  };
  return { store, calls };
}

/** Make a store where another request claims the key first. */
function storeWithLostClaim(winner) {
  const { store, calls } = storeWithLookups(NO_RECORDS, winner);
  store.startProcessing = async () => {
    throw new IdempotencyKeyExistsError("duplicate key");
  };
  return { store, calls };
}

const storeError = new Error("connection refused");

/** Make a store where one method fails. */
const storeThatFails = (method) => ({
  ...createRecordingStore().store,
  [method]: async () => {
    throw storeError;
  }
});

function request({
  method = "POST",
  url,
  source = {},
  key = KEY,
  accept,
  readBody
} = {}) {
  const headers = { "idempotency-key": key, accept };
  return {
    method,
    url,
    source,
    getHeader: (name) => headers[name],
    readBody: readBody ?? (() => BODY)
  };
}

const withoutKey = (fields) => ({
  ...request(fields),
  getHeader: (name) => (name === "accept" ? fields?.accept : undefined)
});

/** The headers that a problem has in addition to the content type. */
const extraHeaders = (problem) =>
  problem === PROBLEMS.inProgress ? { "Retry-After": "1" } : {};

function assertProblem(t, outcome, problem) {
  const { instance } = outcome.body;
  t.match(instance, /^urn:uuid:[0-9a-f-]{36}$/);
  t.strictSame(outcome, {
    kind: "problem",
    status: problem.status,
    headers: {
      ...extraHeaders(problem),
      "Content-Type": "application/problem+json; charset=utf-8"
    },
    body: { ...problem, instance }
  });
}

test("createRequestFlow - rejects invalid options in a fixed order", (t) => {
  const { store } = createRecordingStore();
  const noStore = /^IdempotencyStore must be provided/;

  t.throws(() => createRequestFlow(), { message: noStore });
  t.throws(() => createRequestFlow({ excludeFields: "a", unknown: 1 }), {
    message: noStore
  });
  t.throws(() => createRequestFlow({ store, excludeFields: "a", unknown: 1 }), {
    message: "Unknown option: unknown"
  });
  t.throws(() => createRequestFlow({ store, excludeFields: null }), {
    message: "excludeFields cannot be null"
  });
  t.throws(() => createRequestFlow({ store, unknown: 1 }), {
    message: "Unknown option: unknown"
  });
  t.end();
});

test("createRequestFlow - gives the circuit of the store", (t) => {
  const { circuit } = createRequestFlow({
    store: createRecordingStore().store
  });
  t.equal(circuit.closed, true);
  t.end();
});

test("createRequestFlow - calls the store with the resilience options", async (t) => {
  const { store } = createRecordingStore();
  const { lookup } = store;
  let lookups = 0;
  store.lookup = async (...args) => {
    lookups++;
    if (lookups <= 3) {
      throw storeError;
    }
    return lookup(...args);
  };
  const { begin, circuit } = createRequestFlow({
    store,
    // One attempt more than the default
    resilience: { maxRetries: 4, retryDelayMs: 0 }
  });

  const outcome = await begin(request());
  t.equal(outcome.kind, "run");
  t.equal(lookups, 4);

  await outcome.complete(RESPONSE);
  t.equal(circuit.stats.successes, 3, "counts each store operation");
});

for (const [name, options, flowRequest] of [
  ["a method that is not protected", {}, request({ method: "PUT" })],
  ["a missing optional key", { required: false }, withoutKey()]
]) {
  test(`begin - passes ${name}`, async (t) => {
    const { store, calls } = createRecordingStore();
    const { begin } = createRequestFlow({ store, ...options });
    let reads = 0;

    const outcome = await begin({
      ...flowRequest,
      readBody: () => {
        reads++;
        return BODY;
      }
    });

    t.strictSame(outcome, { kind: "pass" });
    t.equal(reads, 0);
    t.strictSame(calls, []);
  });
}

for (const [name, createStore, createFlowRequest, problem] of [
  ["a missing key", storeWithLookups, withoutKey, PROBLEMS.missingKey],
  [
    "an invalid key",
    storeWithLookups,
    (fields) => request({ ...fields, key: "short" }),
    PROBLEMS.invalidKey
  ],
  [
    "a key in progress",
    () => storeWithLookups(record({ status: "processing" })),
    request,
    PROBLEMS.inProgress
  ],
  [
    "a key with a different payload",
    () => storeWithLookups(DIFFERENT_PAYLOAD_RECORD),
    request,
    PROBLEMS.differentPayload
  ],
  [
    "a payload with a different key",
    () =>
      storeWithLookups({
        byKey: null,
        byFingerprint: { key: "other", fingerprint: FINGERPRINT }
      }),
    request,
    PROBLEMS.differentKey
  ],
  [
    "a store that fails",
    () => ({ store: storeThatFails("lookup") }),
    request,
    PROBLEMS.storeUnavailable
  ]
]) {
  test(`begin - refuses ${name} in each format`, async (t) => {
    t.capture(console, "error");
    const send = (accept) =>
      createRequestFlow({
        store: createStore().store,
        resilience: { maxRetries: 1 }
      }).begin(createFlowRequest({ accept }));

    assertProblem(t, await send(), problem);

    const json = await send("application/json");
    t.strictSame(json, {
      kind: "problem",
      status: problem.status,
      headers: {
        ...extraHeaders(problem),
        "Content-Type": "application/json; charset=utf-8"
      },
      body: { ...problem, instance: json.body.instance }
    });

    const markdown = await send("text/markdown");
    const [instance] = markdown.body.match(/urn:uuid:[0-9a-f-]{36}/);
    t.strictSame(markdown, {
      kind: "problem",
      status: problem.status,
      headers: {
        ...extraHeaders(problem),
        "Content-Type": "text/markdown; charset=utf-8"
      },
      body: formatAsMarkdown({ ...problem, instance })
    });
  });
}

for (const [name, flowRequest, problem] of [
  ["before the store is used", withoutKey, PROBLEMS.missingKey],
  ["for a store that fails", request, PROBLEMS.storeUnavailable]
]) {
  test(`begin - uses the errorFormatter ${name}, but not for Markdown`, async (t) => {
    t.capture(console, "error");
    const formatted = { custom: true };
    const received = [];
    const { begin } = createRequestFlow({
      store: storeThatFails("lookup"),
      resilience: { maxRetries: 1 },
      errorFormatter: (details) => {
        received.push(details);
        return formatted;
      }
    });

    for (const accept of [
      undefined,
      "application/json",
      "application/json;q=0, application/problem+json"
    ]) {
      t.strictSame(await begin(flowRequest({ accept })), {
        kind: "problem",
        status: problem.status,
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: formatted
      });
    }
    t.match(received, [problem, problem, problem]);

    const markdown = await begin(flowRequest({ accept: "text/markdown" }));
    t.equal(markdown.headers["Content-Type"], "text/markdown; charset=utf-8");
    t.match(markdown.body, problem.title);
    t.equal(received.length, 3);
  });
}

for (const [retryAfterMs, expected] of [
  [undefined, "1"],
  [1, "1"],
  [1001, "2"],
  [2000, "2"],
  [false, undefined]
]) {
  test(`begin - sends Retry-After ${expected} for retryAfterMs ${retryAfterMs}`, async (t) => {
    for (const errorFormatter of [undefined, () => ({ custom: true })]) {
      const { store } = storeWithLookups(record({ status: "processing" }));
      const { headers } = await createRequestFlow({
        store,
        retryAfterMs,
        errorFormatter
      }).begin(request());

      t.equal(headers["Retry-After"], expected);
      t.equal("Retry-After" in headers, expected !== undefined);
    }
  });
}

test("begin - sends the problem if the client accepts no format", (t) => {
  const { begin } = createRequestFlow({ store: createRecordingStore().store });

  assertProblem(
    t,
    begin(withoutKey({ accept: "*/*;q=0" })),
    PROBLEMS.missingKey
  );
  t.end();
});

test("begin - the errorFormatter cannot change the status", async (t) => {
  const { begin } = createRequestFlow({
    store: createRecordingStore().store,
    errorFormatter: (problem) => {
      delete problem.status;
      return problem;
    }
  });

  const outcome = await begin(withoutKey());
  t.equal(outcome.status, 400);
  t.notOk("status" in outcome.body);
});

const formatterError = new Error("formatter failed");
const circular = {};
circular.self = circular;
for (const [name, errorFormatter, message] of [
  [
    "throws",
    () => {
      throw formatterError;
    },
    "formatter failed"
  ],
  [
    "is async",
    async () => ({ custom: true }),
    "errorFormatter must not be async"
  ],
  [
    "is async and rejects",
    async () => {
      throw formatterError;
    },
    "errorFormatter must not be async"
  ],
  [
    "returns nothing",
    () => {},
    "errorFormatter must return a value that JSON can contain"
  ],
  ["returns a circular object", () => circular, /circular/],
  [
    "returns a Response",
    () => Response.json({ custom: true }, { status: 201 }),
    "errorFormatter must return the body, not a Response"
  ]
]) {
  test(`begin - sends the problem if the errorFormatter ${name}`, async (t) => {
    const errors = t.capture(console, "error");
    const { begin } = createRequestFlow({
      store: createRecordingStore().store,
      errorFormatter
    });

    assertProblem(t, begin(withoutKey()), PROBLEMS.missingKey);
    const [{ args }] = errors();
    t.equal(args[0], "The errorFormatter failed:");
    t.match(args[1], { message });
  });
}

test("begin - the result of the errorFormatter becomes plain data", async (t) => {
  // Fastify sends a Buffer as it is, and that is not JSON.
  const { begin } = createRequestFlow({
    store: createRecordingStore().store,
    errorFormatter: () => Buffer.from("a")
  });

  const { body } = await begin(withoutKey());
  t.strictSame(body, { type: "Buffer", data: [97] });
  t.notOk(Buffer.isBuffer(body));
});

test("begin - a string from the errorFormatter becomes JSON", async (t) => {
  const { begin } = createRequestFlow({
    store: createRecordingStore().store,
    errorFormatter: (problem) => `"${problem.title}"`
  });

  const { body } = await begin(withoutKey());
  t.equal(JSON.parse(body), `"${PROBLEMS.missingKey.title}"`);
});

test("begin - an empty key is invalid, also if the key is optional", async (t) => {
  const { store, calls } = createRecordingStore();
  const { begin } = createRequestFlow({ store, required: false });

  assertProblem(t, await begin(request({ key: "" })), {
    ...PROBLEMS.invalidKey,
    idempotency_key: ""
  });
  t.strictSame(calls, []);
});

test("begin - uses the key length limits of the application", async (t) => {
  const { begin } = createRequestFlow({
    store: createRecordingStore().store,
    minKeyLength: 21,
    maxKeyLength: 22
  });

  t.equal((await begin(request({ key: "a".repeat(22) }))).kind, "run");
  const key = "a".repeat(23);
  assertProblem(t, await begin(request({ key })), {
    ...PROBLEMS.invalidKey,
    detail: "Idempotency-Key must be between 21-22 characters",
    idempotency_key: key
  });
});

test("scope - refuses a request with a key if the adapter gives no URL", (t) => {
  const logged = t.capture(console, "error");
  const { store, calls } = createRecordingStore();
  const { begin } = createRequestFlow({
    store,
    required: false,
    scope: () => t.fail("called scope")
  });
  const readBody = () => t.fail("read the body");

  for (let i = 0; i < 2; i++) {
    assertProblem(t, begin(request({ readBody })), PROBLEMS.scopeUnavailable);
  }
  assertProblem(
    t,
    begin(request({ key: "short", readBody })),
    PROBLEMS.invalidKey
  );
  t.strictSame(begin(withoutKey({ readBody })), { kind: "pass" });
  t.strictSame(begin(request({ method: "PUT", readBody })), { kind: "pass" });
  const { begin: beginRequired } = createRequestFlow({
    store,
    scope: () => "a"
  });
  assertProblem(t, beginRequired(withoutKey()), PROBLEMS.missingKey);

  t.strictSame(calls, []);
  const entries = logged().map(({ args }) => args);
  t.equal(entries.length, 1, "logs a repeated cause one time");
  t.match(entries[0], [
    "Failed to find the scope of a request:",
    { message: "This adapter does not support the option scope" }
  ]);
  t.end();
});

/** Send a request with a URL to a flow with this `scope`. */
async function beginWithScope(scope, options, fields) {
  const { store, calls } = createRecordingStore();
  const { begin } = createRequestFlow({ store, scope, ...options });
  const outcome = await begin(request({ url: "/orders", ...fields }));
  return { outcome, calls };
}

for (const [name, value, owner] of [
  ["text", "user-1", "user-1"],
  ["an integer", 42, "42"],
  ["the integer 0", 0, "0"],
  ["undefined", undefined, undefined]
]) {
  test(`scope - accepts ${name}`, async (t) => {
    const source = {};
    const { outcome, calls } = await beginWithScope(
      (...args) => {
        t.equal(args.length, 1);
        t.equal(args[0], source, "gets the request of the framework");
        return value;
      },
      {},
      { source }
    );

    const { recordKey, fingerprint } = identifyRequest({
      method: "POST",
      url: "/orders",
      owner,
      key: KEY,
      bodyFingerprint: FINGERPRINT
    });
    t.equal(outcome.kind, "run");
    t.strictSame(calls[0], ["lookup", recordKey, fingerprint]);
    const claim = calls.find(([method]) => method === "startProcessing");
    t.strictSame(claim.slice(1, 3), [recordKey, fingerprint]);
  });
}

const INVALID_OWNER =
  "scope must return a string that is not empty, a safe integer or undefined";
for (const [name, scope, message] of [
  [
    "throws",
    () => {
      throw new Error("no session");
    },
    "no session"
  ],
  [
    "throws undefined",
    () => {
      // eslint-disable-next-line no-throw-literal -- an application can throw any value
      throw undefined;
    },
    undefined
  ],
  ["returns null", () => null, INVALID_OWNER],
  ["returns an empty string", () => "", INVALID_OWNER],
  ["returns NaN", () => NaN, INVALID_OWNER],
  ["returns a fraction", () => 1.5, INVALID_OWNER],
  ["returns an unsafe integer", () => 2 ** 53, INVALID_OWNER],
  ["returns a bigint", () => 1n, INVALID_OWNER],
  ["returns false", () => false, INVALID_OWNER],
  ["returns an object", () => ({ id: "user-1" }), INVALID_OWNER],
  ["returns an array", () => ["user-1"], INVALID_OWNER],
  ["returns a promise", async () => "user-1", "scope must not be async"],
  [
    "returns a promise that rejects",
    async () => {
      throw new Error("no session");
    },
    "scope must not be async"
  ]
]) {
  test(`scope - refuses the request if it ${name}`, async (t) => {
    const logged = t.capture(console, "error");
    const { outcome, calls } = await beginWithScope(
      scope,
      {},
      { readBody: () => t.fail("read the body") }
    );

    assertProblem(t, outcome, PROBLEMS.scopeUnavailable);
    t.strictSame(calls, []);
    const entries = logged().map(({ args }) => args);
    t.equal(entries.length, 1);
    t.equal(entries[0][0], "Failed to find the scope of a request:");
    t.equal(entries[0][1]?.message, message);
    // An unhandled rejection fails the test in the next turn.
    await new Promise((resolve) => setImmediate(resolve));
  });
}

test("scope - refuses a request if the adapter does not give its source", (t) => {
  t.capture(console, "error");
  const { store, calls } = createRecordingStore();
  const { begin } = createRequestFlow({
    store,
    scope: (source) => source?.user?.id
  });
  const withoutSource = { ...request({ url: "/orders" }), source: undefined };

  assertProblem(t, begin(withoutSource), PROBLEMS.scopeUnavailable);
  t.strictSame(calls, []);
  t.end();
});

test("scope - does not start a query that it returns", async (t) => {
  t.capture(console, "error");
  const { outcome } = await beginWithScope(() => ({
    then: () => t.fail("started the query")
  }));
  assertProblem(t, outcome, PROBLEMS.scopeUnavailable);
  await new Promise((resolve) => setImmediate(resolve));
});

test("scope - gets no call for a request that uses no key", (t) => {
  const { store } = createRecordingStore();
  const { begin } = createRequestFlow({
    store,
    required: false,
    scope: () => t.fail("called scope")
  });
  const url = "/orders";

  t.strictSame(begin(request({ url, method: "PUT" })), { kind: "pass" });
  t.strictSame(begin({ ...withoutKey(), url }), { kind: "pass" });
  assertProblem(t, begin(request({ url, key: "short" })), PROBLEMS.invalidKey);
  t.end();
});

test("scope - logs a cause again after a valid result", async (t) => {
  const logged = t.capture(console, "error");
  const results = [null, null, "user-1", null];
  const { begin } = createRequestFlow({
    store: createRecordingStore().store,
    scope: () => results.shift()
  });

  const kinds = [];
  while (results.length > 0) {
    kinds.push((await begin(request({ url: "/orders" }))).kind);
  }

  t.strictSame(kinds, ["problem", "problem", "run", "problem"]);
  t.equal(logged().length, 2);
});

test("scope - the errorFormatter makes the body of the problem", async (t) => {
  t.capture(console, "error");
  const { outcome } = await beginWithScope(() => null, {
    errorFormatter: ({ title }) => ({ title })
  });
  t.equal(outcome.status, 503);
  t.strictSame(outcome.body, { title: "Request scope is unavailable" });
});

test("scope - two owners with the same request do not share a record", async (t) => {
  const records = new Map();
  const { begin } = createRequestFlow({
    store: {
      lookup: async (key, fingerprint) => ({
        byKey: records.get(key) ?? null,
        byFingerprint:
          [...records.values()].find(
            (saved) => saved.fingerprint === fingerprint
          ) ?? null
      }),
      startProcessing: async (key, fingerprint) => {
        records.set(key, { key, fingerprint, status: "processing" });
      },
      complete: async (key, response) => {
        Object.assign(records.get(key), { status: "complete", response });
      }
    },
    scope: ({ user }) => user
  });
  const send = (user) => begin(request({ url: "/orders", source: { user } }));

  for (const user of ["user-1", "user-2", undefined, "undefined", "null"]) {
    const first = await send(user);
    t.equal(first.kind, "run", `the handler runs for ${user}`);
    await first.complete({ ...RESPONSE, body: Buffer.from(`for ${user}`) });
  }
  const replay = await send("user-1");
  t.equal(replay.kind, "replay");
  t.equal(replay.response.text, "for user-1");
});

const EARLIER_RECORD = COMPLETE_RECORD.byKey;
const REPLAY = { kind: "replay", response: { status: 201, text: "created" } };

/**
 * Make a store that contains these records. With `isLate`, another request saves
 * them after the lookup of this request, and this request loses the claim.
 */
function storeWithRecords(records, { isLate = false } = {}) {
  const { store, calls } = createRecordingStore();
  let isVisible = !isLate;
  const find = (isMatch) => (isVisible && records.find(isMatch)) || null;
  store.lookup = async (key, fingerprint) => {
    calls.push(["lookup", key, fingerprint]);
    return {
      byKey: find((saved) => saved.key === key),
      byFingerprint: find((saved) => saved.fingerprint === fingerprint)
    };
  };
  if (isLate) {
    store.startProcessing = async () => {
      isVisible = true;
      throw new IdempotencyKeyExistsError("duplicate key");
    };
  }
  return { store, calls };
}

for (const [name, earlier, expected] of [
  ["a complete record", EARLIER_RECORD, REPLAY],
  [
    "a different payload",
    { ...EARLIER_RECORD, fingerprint: "other" },
    PROBLEMS.differentPayload
  ],
  [
    "a request in progress",
    { ...EARLIER_RECORD, status: "processing", response: undefined },
    PROBLEMS.inProgress
  ],
  [
    "a record that cannot be replayed",
    { ...EARLIER_RECORD, response: undefined },
    PROBLEMS.inProgress
  ]
]) {
  for (const isLate of [false, true]) {
    test(`earlier version - ${name}${isLate ? " after a lost claim" : ""}`, async (t) => {
      const warnings = t.capture(console, "warn");
      const { store, calls } = storeWithRecords([earlier], { isLate });
      const { begin } = createRequestFlow({ store, scope: () => "user-1" });

      const outcome = await begin(request({ url: "/orders?a=1" }));

      if (expected === REPLAY) {
        t.match(outcome, REPLAY);
      } else {
        assertProblem(t, outcome, expected);
      }
      t.notOk(calls.some(([method]) => method === "startProcessing"));
      const isDamaged = name === "a record that cannot be replayed";
      t.strictSame(
        warnings().map(({ args }) => [args[0], args[1].key, args[1].status]),
        isDamaged
          ? [["The idempotency record cannot be replayed:", KEY, "complete"]]
          : []
      );
    });
  }
}

test("earlier version - finds a record only by its fingerprint", async (t) => {
  const { store } = storeWithLookups(NO_RECORDS, {
    byKey: null,
    byFingerprint: EARLIER_RECORD
  });
  const { begin } = createRequestFlow({ store });
  t.match(await begin(request({ url: "/orders" })), REPLAY);
});

test("earlier version - ignores the same payload with a different key", async (t) => {
  const { store } = storeWithRecords([
    { ...EARLIER_RECORD, key: "other-key-12345678901234" }
  ]);
  const { begin } = createRequestFlow({ store });
  t.equal((await begin(request({ url: "/orders" }))).kind, "run");
});

test("earlier version - applies before a new record with a different key", async (t) => {
  const { fingerprint } = identifyRequest({
    method: "POST",
    url: "/orders",
    owner: undefined,
    key: KEY,
    bodyFingerprint: FINGERPRINT
  });
  const { store } = storeWithRecords([
    { ...EARLIER_RECORD, key: "other", fingerprint },
    EARLIER_RECORD
  ]);
  const { begin } = createRequestFlow({ store });
  t.match(await begin(request({ url: "/orders" })), REPLAY);
});

test("earlier version - a request with a new record does one lookup", async (t) => {
  const { recordKey, fingerprint } = identifyRequest({
    method: "POST",
    url: "/orders",
    owner: undefined,
    key: KEY,
    bodyFingerprint: FINGERPRINT
  });
  const { store, calls } = storeWithRecords([
    { ...EARLIER_RECORD, key: recordKey, fingerprint },
    { ...EARLIER_RECORD, fingerprint: "other" }
  ]);
  const { begin } = createRequestFlow({ store });
  t.match(await begin(request({ url: "/orders" })), REPLAY);
  t.strictSame(calls, [["lookup", recordKey, fingerprint]]);
});

test("earlier version - without a URL, there is one lookup", async (t) => {
  const { store, calls } = storeWithRecords([]);
  await createRequestFlow({ store }).begin(request());
  t.strictSame(
    calls.map(([method]) => method),
    ["lookup", "startProcessing"]
  );
});

for (const isLate of [false, true]) {
  test(`earlier version - refuses the request if the second lookup fails${isLate ? " after a lost claim" : ""}`, async (t) => {
    t.capture(console, "error");
    const { store, calls } = storeWithRecords([], { isLate });
    const { lookup, startProcessing } = store;
    let isDown = !isLate;
    store.lookup = async (key, fingerprint) => {
      if (isDown && key === KEY) {
        throw new Error("connection refused");
      }
      return lookup(key, fingerprint);
    };
    store.startProcessing = async (...args) => {
      isDown = true;
      return startProcessing(...args);
    };
    const { begin } = createRequestFlow({
      store,
      resilience: { maxRetries: 0 }
    });
    assertProblem(
      t,
      await begin(request({ url: "/orders" })),
      PROBLEMS.storeUnavailable
    );
    t.notOk(calls.some(([method]) => method === "startProcessing"));
  });
}

test("begin - refuses the key of a stored record", (t) => {
  const { recordKey } = identifyRequest({
    method: "POST",
    url: "/orders",
    owner: "user-1",
    key: KEY,
    bodyFingerprint: FINGERPRINT
  });
  const { store, calls } = createRecordingStore();
  const outcome = createRequestFlow({ store }).begin(
    request({ url: "/orders", key: recordKey })
  );
  t.equal(outcome.status, 400);
  t.strictSame(calls, []);
  t.end();
});

test("begin - does not read the body for an invalid key", async (t) => {
  const { begin } = createRequestFlow({ store: createRecordingStore().store });
  await begin(
    request({ key: "short", readBody: () => t.fail("read the body") })
  );
});

const nestedArrays = (levels) => "[".repeat(levels) + "]".repeat(levels);

for (const [name, readBody] of [
  ["text", () => nestedArrays(20_000)],
  ["a parsed body", () => JSON.stringify(JSON.parse(nestedArrays(20_000)))]
]) {
  test(`begin - refuses ${name} with too many nested levels`, async (t) => {
    const { store, calls } = createRecordingStore();
    const { begin } = createRequestFlow({ store });

    assertProblem(
      t,
      await begin(request({ readBody })),
      PROBLEMS.nestedTooDeeply
    );
    t.strictSame(calls, []);

    const corrected = await begin(request());
    t.equal(corrected.kind, "run", "the key is still free");
  });
}

test("begin - accepts a body with 1000 nested levels", async (t) => {
  const { begin } = createRequestFlow({ store: createRecordingStore().store });

  const outcome = await begin(request({ readBody: () => nestedArrays(1000) }));
  t.equal(outcome.kind, "run");
});

test("begin - rejects with an error of readBody", async (t) => {
  const error = new RangeError("Invalid time value");
  const { store, calls } = createRecordingStore();
  const { begin } = createRequestFlow({ store });

  await t.rejects(
    begin(
      request({
        readBody: () => {
          throw error;
        }
      })
    ),
    error
  );
  t.strictSame(calls, []);
});

for (const method of ["POST", "PATCH"]) {
  test(`begin - claims the key of a ${method} request, and complete saves the response`, async (t) => {
    const { store, calls } = createRecordingStore();
    const { begin } = createRequestFlow({
      store,
      ttlMs: 1234,
      excludeFields: ["timestamp"]
    });
    let reads = 0;

    const outcome = await begin(
      request({
        method,
        readBody: async () => {
          reads++;
          return '{"foo":"bar","timestamp":1}';
        }
      })
    );
    t.equal(outcome.kind, "run");
    t.equal(reads, 1);
    t.strictSame(calls, [
      ["lookup", KEY, FINGERPRINT],
      ["startProcessing", KEY, FINGERPRINT, 1234, { lockTtlMs: 1234 }]
    ]);

    t.equal(await outcome.complete(RESPONSE), undefined);
    t.strictSame(calls[2], [
      "complete",
      KEY,
      {
        status: 201,
        headers: {
          "content-type": "text/plain",
          "x-idempotent-body-encoding": "utf8"
        },
        body: "created"
      }
    ]);
  });
}

test("identity - the store gets the identity of a request with a URL", async (t) => {
  const { store, calls } = createRecordingStore();
  const { begin } = createRequestFlow({ store });
  const { recordKey, fingerprint } = identifyRequest({
    method: "POST",
    url: "/orders?a=1",
    owner: undefined,
    key: KEY,
    bodyFingerprint: FINGERPRINT
  });

  const outcome = await begin(request({ url: "http://a.example/orders?a=1" }));
  await outcome.complete(RESPONSE);

  t.strictSame(
    calls.map((call) => call.slice(0, 2)),
    [
      ["lookup", recordKey],
      ["lookup", KEY],
      ["startProcessing", recordKey],
      ["complete", recordKey]
    ]
  );
  t.equal(calls[0][2], fingerprint);
  t.equal(calls[1][2], FINGERPRINT);
  t.equal(calls[2][2], fingerprint);
});

for (const [name, findRecords, problem] of [
  [
    "a key in progress",
    (recordKey, fingerprint) => ({
      byKey: { key: recordKey, fingerprint, status: "processing" },
      byFingerprint: null
    }),
    PROBLEMS.inProgress
  ],
  [
    "a key in progress that only the fingerprint finds",
    (recordKey, fingerprint) => ({
      byKey: null,
      byFingerprint: { key: recordKey, fingerprint, status: "processing" }
    }),
    PROBLEMS.inProgress
  ],
  [
    "a different payload",
    (recordKey) => ({
      byKey: { key: recordKey, fingerprint: "other", status: "complete" },
      byFingerprint: null
    }),
    PROBLEMS.differentPayload
  ],
  [
    "a different key",
    (_recordKey, fingerprint) => ({
      byKey: null,
      byFingerprint: { key: "other", fingerprint, status: "complete" }
    }),
    PROBLEMS.differentKey
  ]
]) {
  test(`identity - the problem for ${name} has the key of the client`, async (t) => {
    const store = {
      ...createRecordingStore().store,
      lookup: async (...args) => findRecords(...args)
    };
    const { begin } = createRequestFlow({ store });
    assertProblem(t, await begin(request({ url: "/orders" })), problem);
  });
}

test("identity - the warning for a damaged record has the key of the client", async (t) => {
  const logged = t.capture(console, "warn");
  const store = {
    ...createRecordingStore().store,
    lookup: async (key, fingerprint) => ({
      byKey: { key, fingerprint, status: "unknown" },
      byFingerprint: null
    }),
    startProcessing: async () => {
      throw new IdempotencyKeyExistsError("duplicate key");
    }
  };
  await createRequestFlow({ store }).begin(request({ url: "/orders" }));
  t.equal(logged()[0].args[1].key, KEY);
});

for (const [name, options, ttlMs, lockTtlMs] of [
  ["the default is 15 minutes", {}, 86400000, 900000],
  ["a value below ttlMs applies", { ttlMs: 5000, lockTtlMs: 70 }, 5000, 70],
  ["ttlMs limits it", { ttlMs: 1000, lockTtlMs: 60000 }, 1000, 1000]
]) {
  test(`lockTtlMs - ${name}, and complete gets the claim and ttlMs`, async (t) => {
    const { store, calls } = createRecordingStore();
    // A claim can have any value except `undefined`.
    const claim = null;
    const { begin } = createRequestFlow({
      store: {
        ...store,
        startProcessing: async (...args) => {
          await store.startProcessing(...args);
          return claim;
        }
      },
      ...options
    });

    const outcome = await begin(request({ url: "/orders" }));
    await outcome.complete(RESPONSE);

    const callOf = (method) => calls.find(([name]) => name === method);
    const [, claimedKey, , ...claimOptions] = callOf("startProcessing");
    const [, savedKey, , ...saveOptions] = callOf("complete");
    t.strictSame(claimOptions, [ttlMs, { lockTtlMs }]);
    t.strictSame(saveOptions, [{ claim, ttlMs }]);
    t.equal(savedKey, claimedKey);
    t.not(savedKey, KEY);
  });
}

for (const [name, createStore] of [
  ["a complete record", () => storeWithLookups(COMPLETE_RECORD)],
  [
    "a record that only the fingerprint finds",
    () =>
      storeWithLookups({ byKey: null, byFingerprint: COMPLETE_RECORD.byKey })
  ],
  [
    "a lost claim with a complete record",
    () => storeWithLostClaim(COMPLETE_RECORD)
  ]
]) {
  test(`begin - replays ${name}`, async (t) => {
    const { store } = createStore();
    t.strictSame(await createRequestFlow({ store }).begin(request()), {
      kind: "replay",
      response: {
        status: 201,
        headers: {
          "content-type": "text/plain",
          "x-idempotent-replayed": "true"
        },
        body: Buffer.from("created"),
        text: "created",
        isSentBody: true
      }
    });
  });
}

for (const [name, winner, problem, warnedStatus] of [
  [
    "a record in progress",
    record({ status: "processing" }),
    PROBLEMS.inProgress
  ],
  [
    "a record with a different payload",
    DIFFERENT_PAYLOAD_RECORD,
    PROBLEMS.differentPayload
  ],
  ["no record", NO_RECORDS, PROBLEMS.inProgress],
  [
    "a record that cannot be replayed",
    record({ status: "unknown" }),
    PROBLEMS.inProgress,
    "unknown"
  ]
]) {
  test(`begin - refuses a lost claim with ${name}`, async (t) => {
    const warnings = t.capture(console, "warn");
    const { store, calls } = storeWithLostClaim(winner);

    const outcome = await createRequestFlow({ store }).begin(request());

    assertProblem(t, outcome, problem);
    t.equal(calls.length, 2, "looks up the record again");
    t.strictSame(
      warnings().map(({ args }) => args),
      warnedStatus === undefined
        ? []
        : [
            [
              "The idempotency record cannot be replayed:",
              {
                key: KEY,
                status: warnedStatus,
                instance: outcome.body.instance
              }
            ]
          ]
    );
  });
}

for (const [name, store] of [
  ["lookup", storeThatFails("lookup")],
  ["startProcessing", storeThatFails("startProcessing")],
  [
    "the lookup after a lost claim",
    createRaceStubStore({ secondLookup: null, relookupError: storeError })
  ]
]) {
  test(`begin - refuses a request if ${name} fails`, async (t) => {
    t.capture(console, "error");
    const { begin } = createRequestFlow({
      store,
      resilience: { maxRetries: 1 }
    });
    assertProblem(t, await begin(request()), PROBLEMS.storeUnavailable);
  });
}

test("begin - gives an outcome without a promise if it does not need the body", async (t) => {
  const { store } = createRecordingStore();
  const optional = createRequestFlow({ store, required: false });
  const { begin } = createRequestFlow({ store });

  t.strictSame(begin(request({ method: "PUT" })), { kind: "pass" });
  t.strictSame(optional.begin(withoutKey()), { kind: "pass" });
  assertProblem(t, begin(withoutKey()), PROBLEMS.missingKey);
  assertProblem(t, begin(request({ key: "short" })), PROBLEMS.invalidKey);

  const claim = begin(request());
  t.type(claim, Promise);
  t.equal((await claim).kind, "run");
});

const bodyError = new Error("body failed");
for (const [name, readBody] of [
  ["rejects", () => Promise.reject(bodyError)],
  [
    "throws",
    () => {
      throw bodyError;
    }
  ]
]) {
  test(`begin - rejects with the error of readBody if it ${name}`, async (t) => {
    const { store, calls } = createRecordingStore();
    const error = await createRequestFlow({ store })
      .begin(request({ readBody }))
      .catch((reason) => reason);

    t.equal(error, bodyError);
    t.strictSame(calls, []);
  });
}

for (const [name, response, saveError, message] of [
  [
    "the store fails",
    RESPONSE,
    Object.assign(new Error("WRONGPASS"), { command: "secret" }),
    "WRONGPASS"
  ],
  [
    "the response cannot be prepared for the store",
    { ...RESPONSE, body: undefined },
    undefined,
    /must be of type string/
  ]
]) {
  test(`complete - logs an error and does not reject if ${name}`, async (t) => {
    const errors = t.capture(console, "error");
    const { store, calls } = createRecordingStore();
    if (saveError) {
      store.complete = async () => {
        throw saveError;
      };
    }
    const { complete } = await createRequestFlow({ store }).begin(
      request({ url: "/orders" })
    );

    t.equal(await complete(response), undefined);
    const [{ args }, ...others] = errors();
    t.equal(others.length, 0);
    t.equal(args[0], "Failed to cache response:");
    t.match(args[1].message, message);
    t.equal(args[1].command, undefined, "logs only the safe fields");
    t.strictSame(Object.keys(args[2]), ["key", "instance"]);
    t.equal(args[2].key, KEY);
    t.match(args[2].instance, /^urn:uuid:[0-9a-f-]{36}$/);
    t.notOk(
      calls.some(([method]) => method === "complete"),
      "does not save the response"
    );
  });
}
