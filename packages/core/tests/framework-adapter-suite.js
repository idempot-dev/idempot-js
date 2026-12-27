import { setTimeout as sleep } from "node:timers/promises";
import { inspect } from "node:util";
import { test } from "tap";
import { generateFingerprint } from "../src/fingerprint.js";
import { IdempotencyKeyExistsError } from "../src/errors.js";
import { createRaceStubStore } from "./race-store-helper.js";
import { formatAsMarkdown } from "../src/markdown-formatter.js";
import {
  createCaptureTestStore,
  createRecordingStore,
  trackCompletion
} from "./replay-test-stores.js";
import { storedIdentity } from "./stored-identity.js";

/**
 * Validates adapter interface
 * @param {Object} adapter
 * @throws {Error} if adapter is invalid
 */
function validateAdapter(adapter) {
  if (!adapter.name || typeof adapter.name !== "string") {
    throw new Error("Adapter must have a 'name' string property");
  }
  if (typeof adapter.setup !== "function") {
    throw new Error("Adapter must have a 'setup' function");
  }
  if (typeof adapter.createMiddleware !== "function") {
    throw new Error("Adapter must have a 'createMiddleware' function");
  }
  if (typeof adapter.createStore !== "function") {
    throw new Error("Adapter must have a 'createStore' function");
  }
  if (typeof adapter.createReplayApp !== "function") {
    throw new Error("Adapter must have a 'createReplayApp' function");
  }
}

/** The start of a PNG file. It has bytes that are not valid UTF-8, and NUL. */
const PNG_BYTES = Buffer.from("89504e470d0a1a0a0000000dff", "hex");

/**
 * The responses that a replay must reproduce. Each adapter sends them with the
 * native API of its framework.
 *
 * - `body` is one string or Buffer, or null for a response without a body.
 * - `chunks` is a body to send as a stream.
 * - `error` is a message to throw from the handler.
 */
const REPLAY_CASES = {
  "JSON text": {
    headers: { "content-type": "application/json; charset=utf-8" },
    body: '{"id":"é"}'
  },
  "binary data": { headers: { "content-type": "image/png" }, body: PNG_BYTES },
  "text with a NUL character": {
    headers: { "content-type": "text/plain; charset=utf-8" },
    body: "a\0b"
  },
  "text with a byte order mark": {
    headers: { "content-type": "text/csv; charset=utf-8" },
    body: Buffer.concat([Buffer.from("efbbbf", "hex"), Buffer.from("id,name")])
  },
  "text without a charset": {
    headers: { "content-type": "text/plain" },
    chunks: [Buffer.from("plain")]
  },
  "a stream of text": {
    headers: { "content-type": "text/plain; charset=utf-8" },
    chunks: [Buffer.from("first "), Buffer.from("second")]
  },
  "a stream of binary data": {
    headers: { "content-type": "image/png" },
    chunks: [PNG_BYTES.subarray(0, 5), PNG_BYTES.subarray(5)]
  },
  "a stream without a content type": { chunks: [Buffer.from("untyped")] },
  "an empty body": { body: null },
  "status 204": { status: 204, body: null },
  "an error from the handler": { error: "handler failed" },
  "a header with the name of the internal marker": {
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "x-idempotent-body-encoding": "base64"
    },
    body: "aGk="
  }
};

const SPEC_URL =
  "https://datatracker.ietf.org/doc/html/draft-ietf-httpapi-idempotency-key-header-07";
const PROBLEM_KEY = "problem-key-123456789012";

/** A lock time that a test can wait for. */
const LOCK_MS = 100;
const LOCK_REQUEST = {
  method: "POST",
  path: "/test",
  headers: { "idempotency-key": "lock-time-key-123456789" },
  body: { foo: "bar" }
};

/** Make a store with the records that `findRecords` gives for each lookup. */
const createStoreWith = (findRecords) => ({
  ...createRecordingStore().store,
  lookup: async (key, fingerprint) => findRecords(key, fingerprint)
});

const KEY_IN_PROGRESS_PROBLEM = {
  type: `${SPEC_URL}#section-2.6`,
  title: "A request is outstanding for this Idempotency-Key",
  detail: "A request with this idempotency key is already being processed",
  status: 409,
  retryable: true,
  idempotency_key: PROBLEM_KEY
};

/**
 * The requests that get a problem document, without its `instance`.
 *
 * - `key` is the value of the `Idempotency-Key` header.
 * - `body` is the JSON text of the body. Without it, the body is an object.
 * - `createStore` makes the store. Without it, the store is empty.
 */
const PROBLEM_CASES = {
  "a missing key": {
    problem: {
      type: `${SPEC_URL}#section-2.1`,
      title: "Idempotency-Key is missing",
      detail:
        "This operation is idempotent and it requires correct usage of Idempotency Key.",
      status: 400,
      retryable: false
    }
  },
  "an invalid key": {
    key: "short",
    problem: {
      type: `${SPEC_URL}#section-2.1`,
      title: "Invalid Idempotency-Key",
      detail: "Idempotency-Key must be between 21-255 characters",
      status: 400,
      retryable: false,
      idempotency_key: "short"
    }
  },
  "an empty key": {
    key: "",
    problem: {
      type: `${SPEC_URL}#section-2.1`,
      title: "Invalid Idempotency-Key",
      detail: "Idempotency-Key must be between 21-255 characters",
      status: 400,
      retryable: false,
      idempotency_key: ""
    }
  },
  "a body with too many nested levels": {
    key: PROBLEM_KEY,
    // This stays below the size limit of each body parser.
    body: "[".repeat(20_000) + "]".repeat(20_000),
    problem: {
      type: "https://js.idempot.dev/problems#body-nested-too-deeply",
      title: "Request body is nested too deeply",
      detail:
        "The request body has too many nested levels. Send a body with fewer levels.",
      status: 400,
      retryable: false,
      idempotency_key: PROBLEM_KEY
    }
  },
  "a key in progress": {
    key: PROBLEM_KEY,
    createStore: () =>
      createStoreWith((key, fingerprint) => ({
        byKey: { key, fingerprint, status: "processing" },
        byFingerprint: null
      })),
    problem: KEY_IN_PROGRESS_PROBLEM
  },
  "a lost claim of a key in progress": {
    key: PROBLEM_KEY,
    createStore: () =>
      createRaceStubStore({ secondLookup: { status: "processing" } }),
    problem: KEY_IN_PROGRESS_PROBLEM
  },
  "a lost claim without a record": {
    key: PROBLEM_KEY,
    createStore: () => createRaceStubStore({ secondLookup: null }),
    problem: KEY_IN_PROGRESS_PROBLEM
  },
  "a key with a different payload": {
    key: PROBLEM_KEY,
    createStore: () =>
      createStoreWith((key) => ({
        byKey: { key, fingerprint: "other", status: "complete" },
        byFingerprint: null
      })),
    problem: {
      type: `${SPEC_URL}#section-2.2`,
      title: "Idempotency-Key is already used",
      detail: "Idempotency key reused with different request payload",
      status: 422,
      retryable: false,
      idempotency_key: PROBLEM_KEY
    }
  },
  "a payload with a different key": {
    key: PROBLEM_KEY,
    createStore: () =>
      createStoreWith((_key, fingerprint) => ({
        byKey: null,
        byFingerprint: { key: "other", fingerprint, status: "complete" }
      })),
    problem: {
      type: `${SPEC_URL}#section-2.2`,
      title: "Fingerprint conflict",
      detail:
        "This request was already processed with a different idempotency key",
      status: 409,
      retryable: false,
      idempotency_key: PROBLEM_KEY
    }
  }
};

/**
 * The second request, after `POST /test` completed. It differs from the first
 * request only in the fields of `changes`.
 *
 * The result is "replay", "run" if the handler runs, or the status of an error.
 * `withUrl` is the result if the adapter gives the URL to core.
 */
const SECOND_REQUEST_CASES = {
  "the same request": { changes: {}, withoutUrl: "replay", withUrl: "replay" },
  "the same key and body on a different path": {
    changes: { path: "/other" },
    withoutUrl: "replay",
    withUrl: "run"
  },
  "the same key and a different body on a different path": {
    changes: { path: "/other", body: { foo: "different" } },
    withoutUrl: 422,
    withUrl: "run"
  },
  "a new key and the same body on a different path": {
    changes: { path: "/other", key: "second-request-key-22222" },
    withoutUrl: 409,
    withUrl: "run"
  },
  "the same key and body with a slash at the end of the path": {
    changes: { path: "/test/" },
    withoutUrl: "replay",
    withUrl: "run"
  },
  "the same key and body with a different method": {
    changes: { method: "PATCH" },
    withoutUrl: "replay",
    withUrl: "run"
  },
  "the same key and body with a different query string": {
    changes: { path: "/test?dryRun=false" },
    withoutUrl: "replay",
    withUrl: 422
  },
  "a new key and the same body with a different query string": {
    changes: { path: "/test?dryRun=false", key: "second-request-key-22222" },
    withoutUrl: 409,
    withUrl: "run"
  },
  "a new key and the same body": {
    changes: { key: "second-request-key-22222" },
    withoutUrl: 409,
    withUrl: 409
  },
  "the same key and body with a different host": {
    changes: { host: "b.example" },
    withoutUrl: "replay",
    withUrl: "replay"
  }
};

/**
 * The second request, after `POST /test` of `firstUser` completed. `scope`
 * gives the user. The result is the same as in `SECOND_REQUEST_CASES`.
 */
const USER_CASES = {
  "the same request of the same user": {
    firstUser: "user-1",
    changes: { user: "user-1" },
    result: "replay"
  },
  "the same request of a different user": {
    firstUser: "user-1",
    changes: { user: "user-2" },
    result: "run"
  },
  "the same key and a different body of a different user": {
    firstUser: "user-1",
    changes: { user: "user-2", body: { foo: "different" } },
    result: "run"
  },
  "a new key and the same body of a different user": {
    firstUser: "user-1",
    changes: { user: "user-2", key: "second-request-key-22222" },
    result: "run"
  },
  "a new key and the same body of the same user": {
    firstUser: "user-1",
    changes: { user: "user-1", key: "second-request-key-22222" },
    result: 409
  },
  "the same request without a user, after a request with a user": {
    firstUser: "user-1",
    changes: {},
    result: "run"
  },
  "the same request, both without a user": { changes: {}, result: "replay" }
};

/**
 * Send two requests, the second after the store has the response of the first,
 * and make sure that the second has the expected result.
 * @param {Object} t
 * @param {Object} adapter
 * @param {Object} requests
 * @param {Object} [requests.first] - The fields that differ from the defaults
 * @param {Object} requests.second - The fields that differ from the defaults
 * @param {"replay" | "run" | number} requests.result
 * @param {Object} [options] - Options of the middleware
 */
async function checkSecondRequest(
  t,
  adapter,
  { first: firstFields = {}, second: secondFields, result },
  options
) {
  const sqlStore = adapter.createStore();
  const { store, completed } = trackCompletion(sqlStore);
  const { mount, request, teardown } = await adapter.setup();
  const middleware = adapter.createMiddleware({ store, ...options });
  let runs = 0;
  for (const [method, path] of [
    ["POST", "/test"],
    ["POST", "/test/"],
    ["PATCH", "/test"],
    ["POST", "/other"]
  ]) {
    mount(method, path, middleware, async (_req, res) => {
      runs++;
      return res.send({ run: runs });
    });
  }
  const send = async ({
    method = "POST",
    path = "/test",
    host = "a.example",
    key = "second-request-key-11111",
    user,
    body = { foo: "bar" }
  }) =>
    normalizeResponse(
      await request({
        method,
        path,
        headers: {
          host,
          "idempotency-key": key,
          ...(user && { "x-user": user })
        },
        body
      })
    );

  const first = await send(firstFields);
  await completed;
  const second = await send(secondFields);

  t.strictSame(first.body, { run: 1 });
  t.equal(runs, result === "run" ? 2 : 1);
  if (typeof result === "number") {
    t.equal(second.status, result);
    t.equal(
      second.body.idempotency_key,
      secondFields.key ?? "second-request-key-11111",
      "the problem has the key of the client"
    );
  } else {
    t.equal(second.status, 200);
    t.strictSame(second.body, { run: runs });
    t.equal(
      second.headers["x-idempotent-replayed"],
      result === "replay" ? "true" : undefined
    );
  }

  await teardown();
  await sqlStore.close();
}

/**
 * Send one request to an application with one route.
 * @param {Object} adapter
 * @param {Object} options - Options of the middleware
 * @param {{method?: string, headers?: Object, body?: any}} request
 * @param {Function} [handler]
 * @returns {Promise<{status: number, headers: Object, body: any}>}
 */
async function sendOnce(
  adapter,
  options,
  { method = "POST", headers = {}, body = { foo: "bar" } },
  handler = async (_req, res) => res.send({ ok: true })
) {
  const { mount, request, teardown } = await adapter.setup();
  mount(method, "/test", adapter.createMiddleware(options), handler);
  try {
    return normalizeResponse(
      await request({ method, path: "/test", headers, body })
    );
  } finally {
    await teardown();
  }
}

/**
 * Send the same request twice, the second time after the store has the
 * response of the first.
 * @param {Object} adapter
 * @param {Object} response - One of REPLAY_CASES
 * @returns {Promise<{first: Object, replay: Object}>}
 */
async function sendTwice(adapter, response) {
  const sqlStore = adapter.createStore();
  const { store, completed } = trackCompletion(sqlStore);
  const app = await adapter.createReplayApp(
    adapter.createMiddleware({ store }),
    { status: 200, headers: {}, ...response }
  );
  try {
    const first = await app.post("fidelity-key-123456789");
    await completed;
    return { first, replay: await app.post("fidelity-key-123456789") };
  } finally {
    await app.close();
    await sqlStore.close();
  }
}

/**
 * The parts of a response that a replay must keep.
 * @param {{status: number, headers: Object, body: Buffer}} response
 */
function comparable({ status, headers, body }) {
  return {
    status,
    contentType: headers["content-type"],
    body: body.toString("latin1")
  };
}

/**
 * Normalizes response format across frameworks
 * @param {Object} response
 * @returns {Object}
 */
function normalizeResponse(response) {
  if (!response || typeof response !== "object") {
    throw new Error("Adapter request() must return an object");
  }

  return {
    status: response.status ?? response.statusCode,
    headers: response.headers || {},
    body: response.body
  };
}

/**
 * Make the conversion of one body to a stored string fail, as it does for a
 * body that is too long for a string. Calls without an encoding still work,
 * because the test clients use them to read the response.
 * @param {Object} t
 * @param {string} text
 * @returns {Error}
 */
function failToConvert(t, text) {
  const tooLong = Object.assign(new Error("Cannot create a string"), {
    code: "ERR_STRING_TOO_LONG"
  });
  const { toString } = Buffer.prototype;
  t.intercept(Buffer.prototype, "toString", {
    configurable: true,
    writable: true,
    value: function (...args) {
      if (args[0] === "utf8" && this.equals(Buffer.from(text))) {
        throw tooLong;
      }
      return toString.apply(this, args);
    }
  });
  return tooLong;
}

/**
 * Generate framework adapter tests
 * Call this in your adapter test file to run the full test suite
 *
 * @param {Object} adapter
 * @param {string} adapter.name - Framework name (e.g., "hono")
 * @param {Function} adapter.setup - Returns { mount, request, teardown }
 * @param {Function} adapter.createMiddleware - (options) => middleware
 * @param {Function} adapter.createReplayApp - (middleware, response) => { post, close }.
 *   `post(key)` resolves to { status, headers, body }, with the body as a Buffer
 * @param {string[]} [adapter.unsupportedReplays] - Names of REPLAY_CASES to skip
 * @param {boolean} [adapter.givesUrl] - The adapter gives the URL and the request to core
 * @param {Function} [adapter.getHeader] - (request, name) => string | undefined.
 *   Reads a header of the request that `scope` gets
 */
export function runAdapterTests(adapter) {
  validateAdapter(adapter);

  /** The key and the fingerprint that the store gets for `POST /test` */
  const identify = async ({ key, body }) =>
    adapter.givesUrl
      ? storedIdentity({ url: "/test", key, body })
      : { recordKey: key, fingerprint: await generateFingerprint(body) };

  for (const [name, response] of Object.entries(REPLAY_CASES)) {
    if (adapter.unsupportedReplays?.includes(name)) {
      continue;
    }

    test(`${adapter.name} - replays ${name}`, async (t) => {
      const { first, replay } = await sendTwice(adapter, response);

      t.equal(first.headers["x-idempotent-replayed"], undefined);
      t.equal(replay.headers["x-idempotent-body-encoding"], undefined);
      t.same(comparable(replay), comparable(first));
    });
  }

  test(`${adapter.name} - stores a repeated header as one value`, async (t) => {
    const { store, completed } = createCaptureTestStore();
    const app = await adapter.createReplayApp(
      adapter.createMiddleware({ store }),
      { status: 200, headers: { "x-repeated": ["a", "b"] }, body: "ok" }
    );
    t.teardown(() => app.close());

    await app.post("repeated-header-key-1234");
    t.equal((await completed).headers["x-repeated"], "a, b");
  });

  // Test: Store validation
  test(`${adapter.name} - throws when store is not provided`, async (t) => {
    t.throws(
      () => adapter.createMiddleware({}),
      /IdempotencyStore must be provided/i,
      "should throw error about store"
    );
  });

  test(`${adapter.name} - throws when options are not provided`, async (t) => {
    t.throws(
      () => adapter.createMiddleware(),
      /IdempotencyStore must be provided/i,
      "should throw error about store"
    );
  });

  for (const [
    name,
    {
      key,
      body: requestBody,
      createStore = () => createRecordingStore().store,
      problem
    }
  ] of Object.entries(PROBLEM_CASES)) {
    const retryAfter = problem === KEY_IN_PROGRESS_PROBLEM ? "1" : undefined;
    test(`${adapter.name} - sends the problem document for ${name}`, async (t) => {
      const send = (accept) =>
        sendOnce(
          adapter,
          { store: createStore() },
          {
            headers: {
              ...(key !== undefined && { "idempotency-key": key }),
              ...(accept && { accept }),
              ...(requestBody && { "content-type": "application/json" })
            },
            body: requestBody
          }
        );

      for (const [accept, contentType] of [
        [undefined, "application/problem+json; charset=utf-8"],
        ["application/json", "application/json; charset=utf-8"]
      ]) {
        const { status, headers, body } = await send(accept);
        t.equal(status, problem.status);
        t.equal(headers["content-type"], contentType);
        t.equal(headers["retry-after"], retryAfter);
        t.match(body.instance, /^urn:uuid:[0-9a-f-]{36}$/);
        t.strictSame(body, { ...problem, instance: body.instance });
      }

      const { status, headers, body } = await send("text/markdown");
      t.equal(status, problem.status);
      t.equal(headers["content-type"], "text/markdown; charset=utf-8");
      t.equal(headers["retry-after"], retryAfter);
      const [instance] = body.match(/urn:uuid:[0-9a-f-]{36}/);
      t.equal(body, formatAsMarkdown({ ...problem, instance }));
    });
  }

  for (const [name, options, request] of [
    [
      "a GET request with a key",
      {},
      { method: "GET", headers: { "idempotency-key": PROBLEM_KEY }, body: null }
    ],
    ["a POST request without an optional key", { required: false }, {}]
  ]) {
    test(`${adapter.name} - does not call the store for ${name}`, async (t) => {
      const { store, calls } = createRecordingStore();
      const { body } = await sendOnce(adapter, { store, ...options }, request);

      t.strictSame(body, { ok: true });
      t.strictSame(calls, []);
    });
  }

  test(`${adapter.name} - an empty key is not a missing optional key`, async (t) => {
    const { store, calls } = createRecordingStore();
    let isHandlerCalled = false;
    const { status } = await sendOnce(
      adapter,
      { store, required: false },
      { headers: { "idempotency-key": "" } },
      async (_req, res) => {
        isHandlerCalled = true;
        return res.send({ ok: true });
      }
    );

    t.equal(status, 400);
    t.equal(isHandlerCalled, false);
    t.strictSame(calls, []);
  });

  test(`${adapter.name} - gives the store the key, the fingerprint, ttlMs and lockTtlMs`, async (t) => {
    const { store, calls } = createRecordingStore();
    const key = "store-arguments-key-1234";
    await sendOnce(
      adapter,
      {
        store,
        ttlMs: 1234,
        lockTtlMs: 567,
        excludeFields: ["timestamp", "$.nested.id"]
      },
      {
        headers: { "idempotency-key": key },
        body: { data: "test", timestamp: 1, nested: { id: 2, name: "a" } }
      }
    );

    const { recordKey, fingerprint } = await identify({
      key,
      body: JSON.stringify({ data: "test", nested: { name: "a" } })
    });
    t.strictSame(calls[0], ["lookup", recordKey, fingerprint]);
    t.strictSame(
      calls.find(([method]) => method === "startProcessing"),
      ["startProcessing", recordKey, fingerprint, 1234, { lockTtlMs: 567 }]
    );
  });

  test(`${adapter.name} - the handler can read the body after a claim`, async (t) => {
    const { store, calls } = createRecordingStore();
    const { body } = await sendOnce(
      adapter,
      { store },
      {
        headers: {
          "idempotency-key": "readable-body-key-123456",
          "content-type": "application/json"
        },
        body: { foo: "bar" }
      },
      async (req, res) => res.send({ received: req.body })
    );

    t.ok(calls.some(([method]) => method === "startProcessing"));
    t.strictSame(body, { received: { foo: "bar" } });
  });

  // Test: GET pass-through
  test(`${adapter.name} - GET requests pass through without idempotency processing`, async (t) => {
    const store = adapter.createStore();
    const { mount, request, teardown } = await adapter.setup();

    const middleware = adapter.createMiddleware({ store });
    let handlerCalled = false;

    mount("GET", "/test", middleware, async (req, res) => {
      handlerCalled = true;
      return res.send({ ok: true });
    });

    const response = normalizeResponse(
      await request({
        method: "GET",
        path: "/test",
        headers: {},
        body: null
      })
    );

    t.ok(handlerCalled, "handler should be called");
    t.equal(response.status, 200, "should return 200");

    await teardown();
  });

  // Test: Optional key without header
  test(`${adapter.name} - POST without key when optional`, async (t) => {
    const store = adapter.createStore();
    const { mount, request, teardown } = await adapter.setup();

    const middleware = adapter.createMiddleware({ store, required: false });
    let handlerCalled = false;

    mount("POST", "/test", middleware, async (req, res) => {
      handlerCalled = true;
      return res.send({ ok: true });
    });

    const response = normalizeResponse(
      await request({
        method: "POST",
        path: "/test",
        headers: {},
        body: { foo: "bar" }
      })
    );

    t.ok(handlerCalled, "handler should be called");
    t.equal(response.status, 200, "should return 200");

    await teardown();
  });

  // Test: Options with the explicit value undefined
  test(`${adapter.name} - required: undefined gives the default`, async (t) => {
    const store = adapter.createStore();
    const { mount, request, teardown } = await adapter.setup();

    const middleware = adapter.createMiddleware({ store, required: undefined });
    let handlerCalled = false;

    mount("POST", "/test", middleware, async (req, res) => {
      handlerCalled = true;
      return res.send({ ok: true });
    });

    const response = normalizeResponse(
      await request({
        method: "POST",
        path: "/test",
        headers: {},
        body: { foo: "bar" }
      })
    );

    t.equal(response.status, 400);
    t.equal(handlerCalled, false, "handler called");

    await teardown();
  });

  test(`${adapter.name} - ttlMs: undefined gives the default`, async (t) => {
    const ttls = [];
    const store = {
      lookup: async () => ({ byKey: null, byFingerprint: null }),
      startProcessing: async (key, fingerprint, ttlMs) => {
        ttls.push(ttlMs);
      },
      complete: async () => {}
    };
    const { mount, request, teardown } = await adapter.setup();

    const middleware = adapter.createMiddleware({ store, ttlMs: undefined });

    mount("POST", "/test", middleware, async (req, res) => {
      return res.send({ ok: true });
    });

    await request({
      method: "POST",
      path: "/test",
      headers: { "idempotency-key": "undefined-ttl-key-1234" },
      body: { foo: "bar" }
    });

    t.strictSame(ttls, [24 * 60 * 60 * 1000]);

    await teardown();
  });

  test(`${adapter.name} - excludeFields: undefined gives the default`, (t) => {
    const store = adapter.createStore();

    t.doesNotThrow(() =>
      adapter.createMiddleware({ store, excludeFields: undefined })
    );
    t.end();
  });

  test(`${adapter.name} - rejects an unknown option with the value undefined`, (t) => {
    const store = adapter.createStore();

    t.throws(() => adapter.createMiddleware({ store, unknown: undefined }), {
      message: "Unknown option: unknown"
    });
    t.end();
  });

  // Test: Required key missing
  test(`${adapter.name} - POST without key when required returns 400`, async (t) => {
    const store = adapter.createStore();
    const { mount, request, teardown } = await adapter.setup();

    const middleware = adapter.createMiddleware({ store, required: true });

    mount("POST", "/test", middleware, async (req, res) => {
      return res.send({ ok: true });
    });

    const response = normalizeResponse(
      await request({
        method: "POST",
        path: "/test",
        headers: {},
        body: { foo: "bar" }
      })
    );

    t.equal(response.status, 400, "should return 400");
    t.match(
      response.body?.type ||
        response.body?.title ||
        response.body?.detail ||
        JSON.stringify(response.body),
      /idempotency/i,
      "should have idempotency-related error"
    );

    await teardown();
  });

  // Test: Key too long
  test(`${adapter.name} - rejects keys longer than 255 characters`, async (t) => {
    const store = adapter.createStore();
    const { mount, request, teardown } = await adapter.setup();

    const middleware = adapter.createMiddleware({ store });

    mount("POST", "/test", middleware, async (req, res) => {
      return res.send({ ok: true });
    });

    const longKey = "a".repeat(256);
    const response = normalizeResponse(
      await request({
        method: "POST",
        path: "/test",
        headers: { "idempotency-key": longKey },
        body: { foo: "bar" }
      })
    );

    t.equal(response.status, 400, "should return 400");
    t.match(
      response.body?.error || JSON.stringify(response.body),
      /255|too long|maximum/i
    );

    await teardown();
  });

  // Test: Key with comma
  test(`${adapter.name} - rejects keys containing commas`, async (t) => {
    const store = adapter.createStore();
    const { mount, request, teardown } = await adapter.setup();

    const middleware = adapter.createMiddleware({ store });

    mount("POST", "/test", middleware, async (req, res) => {
      return res.send({ ok: true });
    });

    const response = normalizeResponse(
      await request({
        method: "POST",
        path: "/test",
        headers: { "idempotency-key": "key-with,comma-16chars" },
        body: { foo: "bar" }
      })
    );

    t.equal(response.status, 400, "should return 400");
    t.match(response.body?.error || JSON.stringify(response.body), /comma/i);

    await teardown();
  });

  // Test: Empty key
  test(`${adapter.name} - rejects empty key`, async (t) => {
    const store = adapter.createStore();
    const { mount, request, teardown } = await adapter.setup();

    const middleware = adapter.createMiddleware({ store });

    mount("POST", "/test", middleware, async (req, res) => {
      return res.send({ ok: true });
    });

    const response = normalizeResponse(
      await request({
        method: "POST",
        path: "/test",
        headers: { "idempotency-key": "" },
        body: { foo: "bar" }
      })
    );

    t.equal(response.status, 400, "should return 400");

    await teardown();
  });

  // Test: First request caches
  test(`${adapter.name} - caches response on first request`, async (t) => {
    const store = adapter.createStore();
    const { mount, request, teardown } = await adapter.setup();

    const middleware = adapter.createMiddleware({ store });
    let callCount = 0;

    mount("POST", "/test", middleware, async (req, res) => {
      callCount++;
      return res.send({ id: "order-123", count: callCount });
    });

    const response = normalizeResponse(
      await request({
        method: "POST",
        path: "/test",
        headers: { "idempotency-key": "cache-key-12345678901" },
        body: { foo: "bar" }
      })
    );

    t.equal(response.status, 200);
    t.equal(callCount, 1);
    t.equal(response.body?.id, "order-123");

    await teardown();
  });

  // Test: Replay cached response
  test(`${adapter.name} - replays cached response on duplicate request`, async (t) => {
    const store = adapter.createStore();
    const { mount, request, teardown } = await adapter.setup();

    const middleware = adapter.createMiddleware({ store });
    let callCount = 0;

    mount("POST", "/test", middleware, async (req, res) => {
      callCount++;
      return res.send({ id: "order-123", count: callCount, ts: Date.now() });
    });

    await request({
      method: "POST",
      path: "/test",
      headers: { "idempotency-key": "replay-key-12345678901" },
      body: { foo: "bar" }
    });

    const response2 = normalizeResponse(
      await request({
        method: "POST",
        path: "/test",
        headers: { "idempotency-key": "replay-key-12345678901" },
        body: { foo: "bar" }
      })
    );

    t.equal(response2.status, 200);
    t.equal(callCount, 1, "handler should not be called again");
    t.equal(response2.body?.count, 1);

    const replayHeader =
      response2.headers["x-idempotent-replayed"] ||
      response2.headers["X-Idempotent-Replayed"];
    t.equal(replayHeader, "true", "should have replay header");

    await teardown();
  });

  // Test: Coalesced loser through the full middleware stack
  // Two concurrent same-key requests: only the winner's startProcessing
  // reaches the store; the loser takes the lost-race path (409).
  test(`${adapter.name} - coalesces concurrent same-key requests`, async (t) => {
    let startCalls = 0;
    let lookupCount = 0;
    const lookupResolvers = [];
    let resolveWinner;
    const deferredStore = {
      lookup: async () => {
        lookupCount++;
        // Defer the two initial request lookups so both requests are in
        // flight before the winner claims the key; the later
        // lookups return a miss so that the loser takes the 409 branch.
        if (lookupCount <= 2) {
          return new Promise((resolve) => {
            lookupResolvers.push(resolve);
          });
        }
        return { byKey: null, byFingerprint: null };
      },
      startProcessing: async () => {
        startCalls++;
        return new Promise((resolve) => {
          resolveWinner = resolve;
        });
      },
      complete: async () => {}
    };

    const { mount, request, teardown } = await adapter.setup();
    const middleware = adapter.createMiddleware({ store: deferredStore });

    mount("POST", "/test", middleware, async (req, res) => {
      return res.send({ ok: true });
    });

    const requestPromise = () =>
      request({
        method: "POST",
        path: "/test",
        headers: { "idempotency-key": "coalesce-key-12345678901" },
        body: { foo: "bar" }
      });

    const response1 = requestPromise();
    const response2 = requestPromise();

    const waitFor = async (predicate) => {
      for (let i = 0; i < 200; i++) {
        if (predicate()) {
          return;
        }
        await new Promise((r) => setTimeout(r, 5));
      }
      t.fail("timed out waiting for expected middleware state");
    };

    await waitFor(() => lookupResolvers.length === 2);
    // Resolve in FIFO order so request 1 claims the key before request 2
    // reaches startProcessing.
    lookupResolvers[0]({ byKey: null, byFingerprint: null });
    lookupResolvers[1]({ byKey: null, byFingerprint: null });

    await waitFor(() => startCalls === 1);
    resolveWinner();

    const responses = [
      normalizeResponse(await response1),
      normalizeResponse(await response2)
    ];
    const statuses = responses.map((r) => r.status).sort((a, b) => a - b);
    t.same(statuses, [200, 409], "exactly one winner (200), one loser (409)");
    const loser = responses.find((r) => r.status === 409);
    t.match(
      loser.body?.error || JSON.stringify(loser.body),
      /already being processed/i
    );
    t.equal(
      startCalls,
      1,
      "store startProcessing should be called exactly once"
    );

    await teardown();
  });

  // Test: Concurrent processing (explicit state, no timing)
  test(`${adapter.name} - detects concurrent processing with 409`, async (t) => {
    const store = adapter.createStore();
    const { mount, request, teardown } = await adapter.setup();

    // Pre-populate store with "processing" state for the SAME payload the
    // request will send, so it is a same-payload retry (-> 409), not a
    // fingerprint-mismatch (which would be -> 422).
    const { recordKey, fingerprint } = await identify({
      key: "concurrent-key-12345678901",
      body: JSON.stringify({ foo: "bar" })
    });
    await store.startProcessing(recordKey, fingerprint, 60000);

    const middleware = adapter.createMiddleware({ store });

    mount("POST", "/test", middleware, async (req, res) => {
      return res.send({ ok: true });
    });

    const response = normalizeResponse(
      await request({
        method: "POST",
        path: "/test",
        headers: { "idempotency-key": "concurrent-key-12345678901" },
        body: { foo: "bar" }
      })
    );

    t.equal(response.status, 409, "should return 409");
    t.match(
      response.body?.error || JSON.stringify(response.body),
      /already being processed/i
    );

    await teardown();
  });

  // Test: Payload mismatch
  test(`${adapter.name} - detects same key with different payload returns 422`, async (t) => {
    const store = adapter.createStore();
    const { mount, request, teardown } = await adapter.setup();

    const middleware = adapter.createMiddleware({ store });

    mount("POST", "/test", middleware, async (req, res) => {
      return res.send({ ok: true });
    });

    await request({
      method: "POST",
      path: "/test",
      headers: { "idempotency-key": "mismatch-key-12345678901" },
      body: { foo: "bar" }
    });

    const response = normalizeResponse(
      await request({
        method: "POST",
        path: "/test",
        headers: { "idempotency-key": "mismatch-key-12345678901" },
        body: { foo: "different" }
      })
    );

    t.equal(response.status, 422);
    t.match(
      response.body?.error || JSON.stringify(response.body),
      /different.*payload/i
    );

    await teardown();
  });

  // Test: Fingerprint collision
  test(`${adapter.name} - detects different key with same fingerprint returns 409`, async (t) => {
    const store = adapter.createStore();
    const { mount, request, teardown } = await adapter.setup();

    const middleware = adapter.createMiddleware({ store });

    mount("POST", "/test", middleware, async (req, res) => {
      return res.send({ ok: true });
    });

    await request({
      method: "POST",
      path: "/test",
      headers: { "idempotency-key": "key-1-16-chars-longxx" },
      body: { foo: "bar" }
    });

    const response = normalizeResponse(
      await request({
        method: "POST",
        path: "/test",
        headers: { "idempotency-key": "key-2-16-chars-longxx" },
        body: { foo: "bar" }
      })
    );

    t.equal(response.status, 409);
    t.match(
      response.body?.error || JSON.stringify(response.body),
      /different.*key/i
    );

    await teardown();
  });

  for (const [name, { changes, withUrl, withoutUrl }] of Object.entries(
    SECOND_REQUEST_CASES
  )) {
    const result = adapter.givesUrl ? withUrl : withoutUrl;
    test(`${adapter.name} - second request: ${name} gives ${result}`, (t) =>
      checkSecondRequest(t, adapter, { second: changes, result }));
  }

  if (adapter.givesUrl) {
    for (const [name, { firstUser, changes, result }] of Object.entries(
      USER_CASES
    )) {
      test(`${adapter.name} - second request: ${name} gives ${result}`, (t) =>
        checkSecondRequest(
          t,
          adapter,
          { first: { user: firstUser }, second: changes, result },
          {
            scope: (request) =>
              adapter.getHeader(request, "x-user") ?? undefined
          }
        ));
    }

    test(`${adapter.name} - a request in progress does not block a different path`, async (t) => {
      const store = adapter.createStore();
      const { mount, request, teardown } = await adapter.setup();
      const middleware = adapter.createMiddleware({ store });
      const started = Promise.withResolvers();
      const release = Promise.withResolvers();
      mount("POST", "/test", middleware, async (_req, res) => {
        started.resolve();
        await release.promise;
        return res.send({ path: "/test" });
      });
      mount("POST", "/other", middleware, async (_req, res) =>
        res.send({ path: "/other" })
      );
      const send = (path) =>
        request({
          method: "POST",
          path,
          headers: { "idempotency-key": PROBLEM_KEY },
          body: { foo: "bar" }
        });

      const first = send("/test");
      await started.promise;
      const second = await send("/other");
      release.resolve();

      t.strictSame(second.body, { path: "/other" });
      t.strictSame((await first).body, { path: "/test" });
      await teardown();
    });
  }

  for (const [name, scope] of [
    [
      "a scope that fails",
      () => {
        throw new Error("no session");
      }
    ],
    ...(adapter.givesUrl
      ? []
      : [["a scope that the adapter does not support", () => "user-1"]])
  ]) {
    test(`${adapter.name} - refuses a request with ${name}`, async (t) => {
      t.capture(console, "error");
      const { store, calls } = createRecordingStore();
      const { status, body } = await sendOnce(
        adapter,
        { store, scope },
        { headers: { "idempotency-key": PROBLEM_KEY } },
        async (_req, res) => {
          t.fail("called the handler");
          return res.send({});
        }
      );

      t.equal(status, 503);
      t.equal(body.type, "https://js.idempot.dev/problems#scope-unavailable");
      t.strictSame(calls, []);
    });
  }

  test(`${adapter.name} - replays a record from an earlier version`, async (t) => {
    const store = adapter.createStore();
    const fingerprint = await generateFingerprint('{"foo":"bar"}');
    await store.startProcessing(PROBLEM_KEY, fingerprint, 60000);
    await store.complete(PROBLEM_KEY, {
      status: 201,
      headers: { "content-type": "application/json" },
      body: '{"saved":true}'
    });

    const { status, body } = await sendOnce(
      adapter,
      { store },
      { headers: { "idempotency-key": PROBLEM_KEY } },
      async (_req, res) => {
        t.fail("called the handler");
        return res.send({});
      }
    );

    t.equal(status, 201);
    t.strictSame(body, { saved: true });
  });

  // Test: Torn lookup (byKey miss, byFingerprint hit for the same key) with a
  // processing record must 409, not execute the handler uncached.
  test(`${adapter.name} - torn lookup with processing fingerprint record returns 409`, async (t) => {
    let startProcessingCalls = 0;
    const store = {
      lookup: async (key, fingerprint) => {
        return {
          byKey: null,
          byFingerprint: {
            key: key,
            fingerprint: fingerprint,
            status: "processing",
            expiresAt: Date.now() + 60000
          }
        };
      },
      startProcessing: async () => {
        startProcessingCalls++;
      },
      complete: async () => {}
    };

    const { mount, request, teardown } = await adapter.setup();
    const middleware = adapter.createMiddleware({ store });

    let callCount = 0;
    mount("POST", "/test", middleware, async (req, res) => {
      callCount++;
      return res.send({ message: "created" });
    });

    const response = normalizeResponse(
      await request({
        method: "POST",
        path: "/test",
        headers: { "idempotency-key": "torn-key-123456789012" },
        body: { data: "test" }
      })
    );

    t.equal(response.status, 409, "should return 409 for in-flight request");
    t.equal(callCount, 0, "handler must not run for an in-flight key");
    t.equal(startProcessingCalls, 0, "must not attempt to claim a claimed key");

    await teardown();
  });

  // Test: Torn lookup where the fingerprint record is complete must replay the
  // cached response instead of falling through to the handler.
  test(`${adapter.name} - torn lookup with complete fingerprint record replays`, async (t) => {
    const store = {
      lookup: async (key, fingerprint) => {
        return {
          byKey: null,
          byFingerprint: {
            key: key,
            fingerprint: fingerprint,
            status: "complete",
            response: {
              status: 201,
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ message: "created" })
            },
            expiresAt: Date.now() + 60000
          }
        };
      },
      startProcessing: async () => {},
      complete: async () => {}
    };

    const { mount, request, teardown } = await adapter.setup();
    const middleware = adapter.createMiddleware({ store });

    let callCount = 0;
    mount("POST", "/test", middleware, async (req, res) => {
      callCount++;
      return res.send({ message: "executed" });
    });

    const response = normalizeResponse(
      await request({
        method: "POST",
        path: "/test",
        headers: { "idempotency-key": "torn-key-223456789012" },
        body: { data: "test" }
      })
    );

    t.equal(response.status, 201, "should replay the cached response");
    t.equal(callCount, 0, "handler must not run for a completed key");
    t.equal(
      response.body?.message,
      "created",
      "replayed body, not handler body"
    );

    await teardown();
  });

  // Test: Torn lookup at the exists-error recheck site with a processing
  // record must 409. Exercises the reconcileLookup wiring at the
  // IdempotencyKeyExistsError recheck: the initial lookup misses,
  // startProcessing loses the race, and the recheck observes the torn shape
  // {byKey: null, byFingerprint: <same-key record>}.
  test(`${adapter.name} - torn recheck with processing fingerprint record returns 409`, async (t) => {
    let recheckCalls = 0;
    let startProcessingCalls = 0;
    const store = {
      lookup: async (key, fingerprint) => {
        if (startProcessingCalls === 0) {
          return { byKey: null, byFingerprint: null };
        }
        recheckCalls++;
        return {
          byKey: null,
          byFingerprint: {
            key: key,
            fingerprint: fingerprint,
            status: "processing",
            expiresAt: Date.now() + 60000
          }
        };
      },
      startProcessing: async () => {
        startProcessingCalls++;
        throw new IdempotencyKeyExistsError("key exists");
      },
      complete: async () => {}
    };

    const { mount, request, teardown } = await adapter.setup();
    const middleware = adapter.createMiddleware({ store });

    let callCount = 0;
    mount("POST", "/test", middleware, async (req, res) => {
      callCount++;
      return res.send({ message: "executed" });
    });

    const response = normalizeResponse(
      await request({
        method: "POST",
        path: "/test",
        headers: { "idempotency-key": "torn-recheck-12345678901" },
        body: { data: "test" }
      })
    );

    t.equal(response.status, 409, "should return 409 for in-flight request");
    t.equal(callCount, 0, "handler must not run for an in-flight key");
    t.equal(startProcessingCalls, 1, "startProcessing should be called once");
    t.equal(recheckCalls, 1, "recheck lookup should be issued once");

    await teardown();
  });

  // Test: Torn lookup at the exists-error recheck site with a complete record
  // must replay the cached response instead of falling through to the 409
  // fallback (getCachedResponse reads byKey, so the recheck promotion is what
  // makes the completed winner's response visible to the loser).
  test(`${adapter.name} - torn recheck with complete fingerprint record replays`, async (t) => {
    let recheckCalls = 0;
    let startProcessingCalls = 0;
    const store = {
      lookup: async (key, fingerprint) => {
        if (startProcessingCalls === 0) {
          return { byKey: null, byFingerprint: null };
        }
        recheckCalls++;
        return {
          byKey: null,
          byFingerprint: {
            key: key,
            fingerprint: fingerprint,
            status: "complete",
            response: {
              status: 201,
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ message: "created" })
            },
            expiresAt: Date.now() + 60000
          }
        };
      },
      startProcessing: async () => {
        startProcessingCalls++;
        throw new IdempotencyKeyExistsError("key exists");
      },
      complete: async () => {}
    };

    const { mount, request, teardown } = await adapter.setup();
    const middleware = adapter.createMiddleware({ store });

    let callCount = 0;
    mount("POST", "/test", middleware, async (req, res) => {
      callCount++;
      return res.send({ message: "executed" });
    });

    const response = normalizeResponse(
      await request({
        method: "POST",
        path: "/test",
        headers: { "idempotency-key": "torn-recheck-22345678901" },
        body: { data: "test" }
      })
    );

    t.equal(response.status, 201, "should replay the cached response");
    t.equal(callCount, 0, "handler must not run for a completed key");
    t.equal(
      response.body?.message,
      "created",
      "replayed body, not handler body"
    );
    t.equal(startProcessingCalls, 1, "startProcessing should be called once");
    t.equal(recheckCalls, 1, "recheck lookup should be issued once");

    const replayHeader =
      response.headers["x-idempotent-replayed"] ||
      response.headers["X-Idempotent-Replayed"];
    t.equal(replayHeader, "true", "should have replay header");

    await teardown();
  });

  // Test: A record that is neither in progress nor replayable
  const unusableRecords = {
    "unknown status": { status: "unknown" },
    "complete status and no response": { status: "complete" }
  };
  for (const [description, fields] of Object.entries(unusableRecords)) {
    test(`${adapter.name} - record with ${description} returns 409 and logs a warning`, async (t) => {
      const logged = t.capture(console, "warn");
      const store = {
        lookup: async (key, fingerprint) => ({
          byKey: { key, fingerprint, ...fields },
          byFingerprint: null
        }),
        startProcessing: async () => {
          throw new IdempotencyKeyExistsError();
        },
        complete: async () => {}
      };

      const { mount, request, teardown } = await adapter.setup();
      const middleware = adapter.createMiddleware({ store });

      let callCount = 0;
      mount("POST", "/test", middleware, async (req, res) => {
        callCount++;
        return res.send({ message: "created" });
      });

      const response = normalizeResponse(
        await request({
          method: "POST",
          path: "/test",
          headers: { "idempotency-key": "test-key-123456789012" },
          body: { data: "test" }
        })
      );

      t.equal(response.status, 409, "should return a conflict");
      t.equal(callCount, 0, "handler should not be called");
      t.match(
        logged().map(({ args }) => args),
        [
          [
            "The idempotency record cannot be replayed:",
            {
              key: "test-key-123456789012",
              status: fields.status,
              instance: response.body.instance
            }
          ]
        ],
        "should log one warning that identifies the record"
      );

      await teardown();
    });
  }

  // Test: The record expires between the claim and the second lookup
  test(`${adapter.name} - lost claim without a record returns 409 and logs no warning`, async (t) => {
    const logged = t.capture(console, "warn");
    const store = {
      lookup: async () => ({ byKey: null, byFingerprint: null }),
      startProcessing: async () => {
        throw new IdempotencyKeyExistsError();
      },
      complete: async () => {}
    };

    const { mount, request, teardown } = await adapter.setup();
    const middleware = adapter.createMiddleware({ store });

    let callCount = 0;
    mount("POST", "/test", middleware, async (req, res) => {
      callCount++;
      return res.send({ message: "created" });
    });

    const response = normalizeResponse(
      await request({
        method: "POST",
        path: "/test",
        headers: { "idempotency-key": "test-key-123456789012" },
        body: { data: "test" }
      })
    );

    t.equal(response.status, 409, "should return a conflict");
    t.equal(callCount, 0, "handler should not be called");
    t.same(logged(), [], "should not log a warning");

    await teardown();
  });

  // Test: An unusable record that expires between the lookup and the claim
  test(`${adapter.name} - unusable record with a successful claim runs the handler`, async (t) => {
    const calls = [];
    let onComplete;
    const completed = new Promise((resolve) => {
      onComplete = resolve;
    });
    const store = {
      lookup: async (key, fingerprint) => ({
        byKey: { key, fingerprint, status: "unknown" },
        byFingerprint: null
      }),
      startProcessing: async () => {
        calls.push("startProcessing");
      },
      complete: async () => {
        calls.push("complete");
        onComplete();
      }
    };

    const { mount, request, teardown } = await adapter.setup();
    const middleware = adapter.createMiddleware({ store });

    mount("POST", "/test", middleware, async (req, res) => {
      calls.push("handler");
      return res.send({ message: "created" });
    });

    const response = normalizeResponse(
      await request({
        method: "POST",
        path: "/test",
        headers: { "idempotency-key": "test-key-123456789012" },
        body: { data: "test" }
      })
    );

    t.equal(response.status, 200, "should return the handler response");
    // Express and Fastify save the response after they send it.
    await completed;
    t.same(calls, ["startProcessing", "handler", "complete"]);

    await teardown();
  });

  // Test: Store failures before the handler
  const storeError = new Error("connect ECONNREFUSED");
  const failingStores = {
    lookup: {
      lookup: async () => {
        throw storeError;
      }
    },
    startProcessing: {
      startProcessing: async () => {
        throw storeError;
      }
    },
    "the lookup after a lost claim": createRaceStubStore({
      secondLookup: null,
      relookupError: storeError
    })
  };
  const failedCalls = {
    lookup: "lookup",
    startProcessing: "startProcessing",
    "the lookup after a lost claim": "lookup"
  };
  for (const [operation, methods] of Object.entries(failingStores)) {
    test(`${adapter.name} - returns 503 when ${operation} fails`, async (t) => {
      const logged = t.capture(console, "error");
      const store = Object.assign(adapter.createStore(), methods);

      const { mount, request, teardown } = await adapter.setup();
      const middleware = adapter.createMiddleware({ store });

      let callCount = 0;
      mount("POST", "/test", middleware, async (req, res) => {
        callCount++;
        return res.send({ ok: true });
      });

      const response = normalizeResponse(
        await request({
          method: "POST",
          path: "/test",
          headers: { "idempotency-key": "test-key-123456789012" },
          body: { foo: "bar" }
        })
      );

      t.equal(response.status, 503);
      t.strictSame(
        response.body,
        {
          type: "https://js.idempot.dev/problems#store-unavailable",
          title: "Service temporarily unavailable",
          detail:
            "The idempotency store is temporarily unavailable. Please retry.",
          status: 503,
          instance: response.body.instance,
          retryable: true
        },
        "should not contain the cause"
      );
      t.equal(callCount, 0, "handler should not be called");
      t.strictSame(
        logged().map(({ args }) => args),
        [[`Idempotency store ${failedCalls[operation]} failed:`, storeError]]
      );

      await teardown();
    });
  }

  test(`${adapter.name} - a retry after a crash runs the handler`, async (t) => {
    const store = adapter.createStore();
    const complete = store.complete.bind(store);
    const crashed = Promise.withResolvers();
    const saved = Promise.withResolvers();
    let runs = 0;
    // A process that stops before it saves the response leaves its claim.
    store.complete = async (...args) => {
      if (runs === 1) {
        return crashed.resolve();
      }
      await complete(...args);
      saved.resolve();
    };
    const { mount, request, teardown } = await adapter.setup();
    mount(
      "POST",
      "/test",
      adapter.createMiddleware({ store, lockTtlMs: LOCK_MS }),
      async (_req, res) => res.send({ run: ++runs })
    );
    const send = () => request(LOCK_REQUEST);

    await send();
    await crashed.promise;
    await sleep(LOCK_MS + 50);
    t.strictSame(normalizeResponse(await send()).body, { run: 2 });
    await saved.promise;
    await sleep(LOCK_MS + 50);
    // The lock time of the second request ended, but its response stays.
    const replay = normalizeResponse(await send());
    t.strictSame(replay.body, { run: 2 });
    t.equal(replay.headers["x-idempotent-replayed"], "true");

    await teardown();
    await store.close();
  });

  test(`${adapter.name} - a late response does not replace the response of a retry`, async (t) => {
    const logged = t.capture(console, "error");
    const store = adapter.createStore();
    const complete = store.complete.bind(store);
    const saved = Promise.withResolvers();
    const rejected = Promise.withResolvers();
    store.complete = (...args) =>
      complete(...args).then(saved.resolve, (error) => {
        rejected.resolve();
        throw error;
      });
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    let runs = 0;
    const { mount, request, teardown } = await adapter.setup();
    mount(
      "POST",
      "/test",
      adapter.createMiddleware({ store, lockTtlMs: LOCK_MS }),
      async (_req, res) => {
        const run = ++runs;
        if (run === 1) {
          started.resolve();
          await release.promise;
        }
        return res.send({ run });
      }
    );
    const send = () => request(LOCK_REQUEST);

    const late = send();
    await started.promise;
    await sleep(LOCK_MS + 50);
    t.strictSame(normalizeResponse(await send()).body, { run: 2 });
    await saved.promise;
    release.resolve();
    t.strictSame(normalizeResponse(await late).body, { run: 1 });
    await rejected.promise;
    // The adapter gets the error a few microtasks after the call.
    await new Promise((done) => setImmediate(done));

    t.strictSame(normalizeResponse(await send()).body, { run: 2 });
    t.equal(runs, 2);
    const entries = logged().map(({ args }) => args);
    t.equal(entries.length, 1);
    t.equal(entries[0][0], "Failed to cache response:");
    t.match(inspect(entries[0][1]), /Claim lost/);

    await teardown();
    await store.close();
  });

  // Test: complete failure (should not fail request)
  test(`${adapter.name} - continues when complete fails`, async (t) => {
    const logged = t.capture(console, "error");
    const completeError = Object.assign(new Error("WRONGPASS"), {
      command: { name: "auth", args: ["secret-password"] }
    });
    const { promise: completeCalled, resolve } = Promise.withResolvers();
    const store = adapter.createStore();
    store.complete = async () => {
      resolve();
      throw completeError;
    };

    const { mount, request, teardown } = await adapter.setup();
    const middleware = adapter.createMiddleware({ store });

    mount("POST", "/test", middleware, async (req, res) => {
      return res.send({ ok: true });
    });

    const response = normalizeResponse(
      await request({
        method: "POST",
        path: "/test",
        headers: { "idempotency-key": "test-key-123456789012" },
        body: { foo: "bar" }
      })
    );

    t.equal(response.status, 200, "should return 200 even if complete fails");
    // Express and Fastify save the response after they send it.
    await completeCalled;
    // The adapter gets the error a few microtasks after the call.
    await new Promise((done) => setImmediate(done));
    const entries = logged();
    t.strictSame(
      entries.map(({ args }) => args.slice(0, 2)),
      [["Failed to cache response:", new Error("WRONGPASS")]]
    );
    t.equal(entries[0].args[2].key, "test-key-123456789012");
    t.equal(entries[0].args[1].stack, completeError.stack);
    t.notMatch(
      inspect(entries, { depth: Infinity }),
      "secret-password",
      "should not log the other fields of the error"
    );

    await teardown();
  });

  test(`${adapter.name} - sends a response that cannot be prepared for the store`, async (t) => {
    const logged = t.capture(console, "error");
    const { store, calls } = createRecordingStore();
    const tooLong = failToConvert(t, '{"huge":true}');
    const { mount, request, teardown } = await adapter.setup();
    mount(
      "POST",
      "/test",
      adapter.createMiddleware({ store }),
      async (_req, res) => res.send({ huge: true })
    );

    const response = await request({
      method: "POST",
      path: "/test",
      headers: { "idempotency-key": PROBLEM_KEY },
      body: { foo: "bar" }
    });
    // Express and Fastify save the response after they send it.
    await new Promise((done) => setImmediate(done));

    t.equal(calls.at(-1)[0], "startProcessing", "does not save the response");
    t.equal(response.status, 200);
    t.strictSame(response.body, { huge: true });
    t.strictSame(
      logged().map(({ args }) => args.slice(0, 2)),
      [["Failed to cache response:", tooLong]]
    );
    await teardown();
  });

  // Test: Field exclusion
  test(`${adapter.name} - field exclusion works correctly`, async (t) => {
    const store = adapter.createStore();
    const { mount, request, teardown } = await adapter.setup();

    const middleware = adapter.createMiddleware({
      store,
      excludeFields: ["timestamp"]
    });
    let callCount = 0;

    mount("POST", "/test", middleware, async (req, res) => {
      callCount++;
      return res.send({ ok: true });
    });

    await request({
      method: "POST",
      path: "/test",
      headers: { "idempotency-key": "exclude-key-12345678901" },
      body: { data: "test", timestamp: "2024-01-01" }
    });

    const response = normalizeResponse(
      await request({
        method: "POST",
        path: "/test",
        headers: { "idempotency-key": "exclude-key-12345678901" },
        body: { data: "test", timestamp: "2024-01-02" }
      })
    );

    t.equal(response.status, 200);
    t.equal(callCount, 1);

    await teardown();
  });

  // Test: PATCH method
  test(`${adapter.name} - PATCH method is protected`, async (t) => {
    const store = adapter.createStore();
    const { mount, request, teardown } = await adapter.setup();

    const middleware = adapter.createMiddleware({ store });
    let callCount = 0;

    mount("PATCH", "/test", middleware, async (req, res) => {
      callCount++;
      return res.send({ updated: true });
    });

    await request({
      method: "PATCH",
      path: "/test",
      headers: { "idempotency-key": "patch-key-12345678901" },
      body: { data: "test" }
    });

    const response = normalizeResponse(
      await request({
        method: "PATCH",
        path: "/test",
        headers: { "idempotency-key": "patch-key-12345678901" },
        body: { data: "test" }
      })
    );

    t.equal(response.status, 200);
    t.equal(callCount, 1);

    await teardown();
  });

  // Test: Empty body
  test(`${adapter.name} - handles empty body`, async (t) => {
    const store = adapter.createStore();
    const { mount, request, teardown } = await adapter.setup();

    const middleware = adapter.createMiddleware({ store });

    mount("POST", "/test", middleware, async (req, res) => {
      return res.send({ ok: true });
    });

    const response = normalizeResponse(
      await request({
        method: "POST",
        path: "/test",
        headers: { "idempotency-key": "empty-body-key-123456" },
        body: null
      })
    );

    t.equal(response.status, 200);

    await teardown();
  });

  // Test: String body
  test(`${adapter.name} - handles string body`, async (t) => {
    const store = adapter.createStore();
    const { mount, request, teardown } = await adapter.setup();

    const middleware = adapter.createMiddleware({ store });

    mount("POST", "/test", middleware, async (req, res) => {
      return res.send({ received: req.body });
    });

    const response = normalizeResponse(
      await request({
        method: "POST",
        path: "/test",
        headers: {
          "idempotency-key": "string-body-key-123456",
          "content-type": "text/plain"
        },
        body: "plain text body"
      })
    );

    t.equal(response.status, 200);

    await teardown();
  });

  // Test: Circuit breaker exposure
  test(`${adapter.name} - exposes circuit breaker`, async (t) => {
    const store = adapter.createStore();
    const middleware = adapter.createMiddleware({ store });
    const { circuit } = middleware;
    t.ok(circuit, "should expose circuit breaker");
    t.equal(circuit.closed, true, "closed should give the state");
    t.equal(circuit.opened, false, "opened should give the state");
    t.equal(circuit.halfOpen, false, "halfOpen should give the state");
    t.type(circuit.status, "object", "status should not be a state name");
    t.equal(circuit.status.stats.fires, 0, "status should contain the stats");
    t.equal(circuit.stats.fires, 0, "stats should contain the counts");

    const events = [];
    const removed = () => events.push("removed");
    circuit
      .on("open", () => events.push("open"))
      .once("close", () => events.push("close"))
      .on("open", removed)
      .off("open", removed);
    circuit.open();
    circuit.close();
    t.same(events, ["open", "close"], "listeners should get state changes");
  });

  // Test: String response body with caching
  test(`${adapter.name} - handles string response body`, async (t) => {
    const store = adapter.createStore();
    const { mount, request, teardown } = await adapter.setup();

    const middleware = adapter.createMiddleware({ store });

    mount("POST", "/test", middleware, async (req, res) => {
      return res.send("text response");
    });

    const response1 = normalizeResponse(
      await request({
        method: "POST",
        path: "/test",
        headers: { "idempotency-key": "string-response-key-123" },
        body: { foo: "bar" }
      })
    );

    t.equal(response1.status, 200);
    t.equal(response1.body, "text response");

    const response2 = normalizeResponse(
      await request({
        method: "POST",
        path: "/test",
        headers: { "idempotency-key": "string-response-key-123" },
        body: { foo: "bar" }
      })
    );

    t.equal(response2.status, 200);
    t.equal(response2.headers["x-idempotent-replayed"], "true");
    t.equal(response2.body, "text response");

    await teardown();
  });

  // Test: Resilience retries until success
  test(`${adapter.name} - withResilience retries until success`, async (t) => {
    const lookedUpKeys = [];
    const flakyStore = {
      lookup: (key) => {
        lookedUpKeys.push(key);
        if (lookedUpKeys.length < 3) {
          throw new Error("Transient error");
        }
        return Promise.resolve({ byKey: null, byFingerprint: null });
      },
      startProcessing: () => Promise.resolve(),
      complete: () => Promise.resolve()
    };

    const { mount, request, teardown } = await adapter.setup();
    const middleware = adapter.createMiddleware({ store: flakyStore });

    mount("POST", "/test", middleware, async (req, res) => {
      return res.send({ ok: true });
    });

    const response = normalizeResponse(
      await request({
        method: "POST",
        path: "/test",
        headers: { "idempotency-key": "test-key-123456789012" },
        body: { foo: "bar" }
      })
    );

    t.equal(response.status, 200, "should succeed after retries");
    const [firstKey] = lookedUpKeys;
    const attempts = lookedUpKeys.filter((key) => key === firstKey);
    t.equal(attempts.length, 3, "should retry 3 times");

    await teardown();
  });

  // Test: Custom errorFormatter transforms JSON error body
  test(`${adapter.name} - custom errorFormatter transforms JSON error body`, async (t) => {
    const store = adapter.createStore();
    const { mount, request, teardown } = await adapter.setup();

    const customFormatter = (problem) => ({
      error: problem.title,
      message: problem.detail,
      code: problem.status
    });

    const middleware = adapter.createMiddleware({
      store,
      required: true,
      errorFormatter: customFormatter
    });

    mount("POST", "/test", middleware, async (req, res) => {
      return res.send({ ok: true });
    });

    const response = normalizeResponse(
      await request({
        method: "POST",
        path: "/test",
        headers: {},
        body: { foo: "bar" }
      })
    );

    t.equal(response.status, 400, "should return 400");
    const contentType = response.headers["content-type"] || "";
    t.ok(
      contentType.includes("application/json"),
      "should return JSON content type"
    );
    t.notOk(
      contentType.includes("problem+json"),
      "should not return problem+json"
    );
    t.equal(
      response.body?.error,
      "Idempotency-Key is missing",
      "should have custom error field"
    );
    t.equal(
      response.body?.message,
      "This operation is idempotent and it requires correct usage of Idempotency Key.",
      "should have custom message field"
    );
    t.equal(response.body?.code, 400, "should have custom code field");
    t.notOk(response.body?.type, "should not have RFC 9457 type field");

    await teardown();
  });

  // Test: Custom errorFormatter applies after a lost claim
  const lostClaimLookups = {
    "no record": {
      status: 409,
      recheck: async () => ({ byKey: null, byFingerprint: null })
    },
    "a processing record": {
      status: 409,
      recheck: async (key, fingerprint) => ({
        byKey: { key, fingerprint, status: "processing" },
        byFingerprint: null
      })
    },
    "a failed lookup": {
      status: 503,
      recheck: async () => {
        throw new Error("store down");
      }
    }
  };
  for (const [description, { status, recheck }] of Object.entries(
    lostClaimLookups
  )) {
    test(`${adapter.name} - custom errorFormatter applies to a lost claim with ${description}`, async (t) => {
      let claimLost = false;
      const store = {
        lookup: async (key, fingerprint) =>
          claimLost
            ? recheck(key, fingerprint)
            : { byKey: null, byFingerprint: null },
        startProcessing: async () => {
          claimLost = true;
          throw new IdempotencyKeyExistsError();
        },
        complete: async () => {}
      };

      const { mount, request, teardown } = await adapter.setup();
      const middleware = adapter.createMiddleware({
        store,
        resilience: { maxRetries: 0 },
        errorFormatter: (problem) => ({ code: problem.status })
      });

      mount("POST", "/test", middleware, async (req, res) => {
        return res.send({ ok: true });
      });

      const response = normalizeResponse(
        await request({
          method: "POST",
          path: "/test",
          headers: { "idempotency-key": "test-key-123456789012" },
          body: { foo: "bar" }
        })
      );

      t.equal(response.status, status, `should return ${status}`);
      t.same(response.body, { code: status }, "should send the custom body");

      await teardown();
    });
  }

  // Test: Markdown format ignores errorFormatter
  test(`${adapter.name} - markdown format ignores errorFormatter`, async (t) => {
    const store = adapter.createStore();
    const { mount, request, teardown } = await adapter.setup();

    const customFormatter = () => ({ custom: true });

    const middleware = adapter.createMiddleware({
      store,
      required: true,
      errorFormatter: customFormatter
    });

    mount("POST", "/test", middleware, async (req, res) => {
      return res.send({ ok: true });
    });

    const response = normalizeResponse(
      await request({
        method: "POST",
        path: "/test",
        headers: { accept: "text/markdown" },
        body: { foo: "bar" }
      })
    );

    t.equal(response.status, 400, "should return 400");
    const body = typeof response.body === "string" ? response.body : "";
    t.ok(body.includes("---"), "should have YAML frontmatter");
    t.ok(
      body.includes("Idempotency-Key is missing"),
      "should have original title"
    );

    await teardown();
  });
}
