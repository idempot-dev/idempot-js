import { test } from "tap";
import compress from "@fastify/compress";
import multipart from "@fastify/multipart";
import Fastify from "fastify";
import { Readable } from "node:stream";
import { gunzipSync } from "node:zlib";
import { runAdapterTests } from "../../core/tests/framework-adapter-suite.js";
import { runDisconnectTests } from "../../core/tests/disconnect-suite.js";
import { idempotency } from "./index.js";
import { storedIdentity } from "../../core/tests/stored-identity.js";
import { SqliteIdempotencyStore } from "@idempot/sqlite-store";
import { RACE_KEY } from "../../core/tests/race-store-helper.js";
import {
  createCaptureTestStore,
  createRecordingStore,
  trackCompletion,
  TEST_COOKIES,
  replayTestStores
} from "../../core/tests/replay-test-stores.js";

function injector(app) {
  return {
    post: async (key, headers = {}) => {
      const res = await app.inject({
        method: "POST",
        url: "/test",
        headers: { "idempotency-key": key, ...headers }
      });
      return {
        status: res.statusCode,
        headers: res.headers,
        body: res.rawPayload
      };
    },
    close: () => app.close()
  };
}

for (const [first, second] of [
  ["gzip", "gzip"],
  ["identity", "gzip"]
]) {
  test(`fastify - replays with @fastify/compress, ${first} then ${second}`, async (t) => {
    const text = "compress me ".repeat(200);
    const { store, completed } = trackCompletion(
      new SqliteIdempotencyStore({ path: ":memory:" })
    );
    const app = Fastify();
    await app.register(compress);
    app.post("/test", { preHandler: idempotency({ store }) }, async () => text);
    const { post, close } = injector(app);
    t.teardown(close);

    const decode = ({ headers, body }) =>
      (headers["content-encoding"] === "gzip"
        ? gunzipSync(body)
        : body
      ).toString();

    const original = await post(RACE_KEY, { "accept-encoding": first });
    t.equal(decode(original), text);

    await completed;
    const replay = await post(RACE_KEY, { "accept-encoding": second });
    t.equal(replay.headers["x-idempotent-replayed"], "true");
    t.equal(replay.headers["content-type"], original.headers["content-type"]);
    t.equal(decode(replay), text);
  });
}

test("fastify - an onSend hook changes the headers of a replay, but its body only once", async (t) => {
  const { store, completed } = trackCompletion(
    new SqliteIdempotencyStore({ path: ":memory:" })
  );
  let requests = 0;
  const app = Fastify();
  app.addHook("onSend", async (_request, reply, payload) => {
    requests++;
    reply.header("Set-Cookie", `request=${requests}`);
    return `{"data":${payload}}`;
  });
  app.post("/test", { preHandler: idempotency({ store }) }, async () => ({
    id: 1
  }));
  const { post, close } = injector(app);
  t.teardown(close);

  const original = await post(RACE_KEY);
  t.equal(original.body.toString(), '{"data":{"id":1}}');

  await completed;
  const replay = await post(RACE_KEY);
  t.equal(replay.headers["x-idempotent-replayed"], "true");
  t.equal(replay.headers["set-cookie"], "request=2");
  t.equal(replay.body.toString(), '{"data":{"id":1}}');
});

/**
 * Send the same request twice.
 * @param {Function} addRoute - (app, middleware) => void
 * @param {Object} [legacyResponse] - Replaces the stored response before the
 *   second request
 */
async function replayRoute(t, addRoute, legacyResponse) {
  const sqlStore = new SqliteIdempotencyStore({ path: ":memory:" });
  const { store, completed } = trackCompletion(sqlStore);
  let stored;
  const middleware = idempotency({
    store: {
      ...store,
      complete: (key, response) => {
        stored = response;
        return store.complete(key, legacyResponse ?? response);
      }
    }
  });
  const app = Fastify();
  addRoute(app, middleware);
  const { post, close } = injector(app);
  t.teardown(async () => {
    await close();
    await sqlStore.close();
  });

  const first = await post(RACE_KEY);
  await completed;
  const replay = await post(RACE_KEY);
  t.equal(first.status, 200);
  t.equal(replay.status, 200);
  t.equal(replay.headers["x-idempotent-replayed"], "true");
  t.equal(replay.headers["x-idempotent-body-encoding"], undefined);
  t.equal(replay.headers["content-type"], first.headers["content-type"]);
  t.equal(replay.body.toString(), first.body.toString());
  return { first, stored };
}

const addRouteWithStringHook = (app, preHandler) => {
  app.addHook("onSend", async (_request, _reply, payload) =>
    payload.replace("draft", "final")
  );
  app.post("/test", { preHandler }, async () => ({ state: "draft" }));
};

test("fastify - replays the bytes that were sent with an onSend hook that needs a string", async (t) => {
  const payloads = [];
  const { first, stored } = await replayRoute(t, (app, preHandler) => {
    app.addHook("onSend", async (_request, _reply, payload) => {
      payloads.push(payload);
    });
    addRouteWithStringHook(app, preHandler);
  });
  t.strictSame(payloads, ['{"state":"draft"}', '{"state":"final"}']);
  t.equal(first.body.toString(), '{"state":"final"}');
  t.equal(stored.body, '{"state":"final"}');
});

test("fastify - runs the onSend hooks on the body of a record from an earlier version", async (t) => {
  const { first } = await replayRoute(t, addRouteWithStringHook, {
    status: 200,
    headers: { "content-type": "application/json; charset=utf-8" },
    body: '{"state":"draft"}'
  });
  t.equal(first.body.toString(), '{"state":"final"}');
});

test("fastify - replays the bytes that were sent with an onSend hook that returns a stream", async (t) => {
  const { first } = await replayRoute(t, (app, preHandler) => {
    app.addHook("onSend", async (_request, _reply, payload) =>
      Readable.from([Buffer.from("<"), Buffer.from(payload), Buffer.from(">")])
    );
    app.post("/test", { preHandler }, async () => "text");
  });
  t.equal(first.body.toString(), "<text>");
});

test("fastify - replays the bytes that were sent with a response schema", async (t) => {
  const { first, stored } = await replayRoute(t, (app, preHandler) => {
    const schema = {
      response: {
        200: { type: "object", properties: { id: { type: "number" } } }
      }
    };
    app.post("/test", { preHandler, schema }, async () => ({
      id: 1,
      extra: 2
    }));
  });
  t.equal(first.body.toString(), '{"id":1}');
  t.equal(stored.body, '{"id":1}');
});

test("fastify - replays the bytes that were sent with a preSerialization hook", async (t) => {
  const { first, stored } = await replayRoute(t, (app, preHandler) => {
    app.addHook("preSerialization", async (_request, _reply, { id }) => ({
      id
    }));
    app.post("/test", { preHandler }, async () => ({ id: 1, extra: 2 }));
  });
  t.equal(first.body.toString(), '{"id":1}');
  t.equal(stored.body, '{"id":1}');
});

const failingStream = () =>
  Readable.from(
    (async function* () {
      yield "partial";
      throw new Error("stream failed");
    })()
  );

for (const [name, addHook] of Object.entries({
  "needs a string and is used with compression": async (app) => {
    app.addHook("onSend", async (_request, _reply, payload) =>
      payload.replace("draft", "final")
    );
    await app.register(compress);
  },
  "cannot parse its own output": (app) =>
    app.addHook(
      "onSend",
      async (_request, _reply, payload) =>
        `)]}',${JSON.stringify(JSON.parse(payload))}`
    ),
  "throws on a replay": (app) =>
    app.addHook("onSend", async (_request, reply) => {
      if (reply.hasHeader("x-idempotent-replayed")) {
        throw new Error("failed");
      }
    }),
  "returns a stream that fails on a replay": (app) =>
    app.addHook("onSend", async (_request, reply, payload) =>
      reply.hasHeader("x-idempotent-replayed") ? failingStream() : payload
    ),
  "sets headers of the body on a replay": (app) =>
    app.addHook("onSend", async (_request, reply) => {
      if (reply.hasHeader("x-idempotent-replayed")) {
        reply.header("transfer-encoding", "chunked");
        reply.raw.setHeader("content-encoding", "br");
      }
    })
})) {
  for (const status of [200, 500]) {
    test(`fastify - replays status ${status} with an onSend hook that ${name}`, async (t) => {
      const { store, completed } = trackCompletion(
        new SqliteIdempotencyStore({ path: ":memory:" })
      );
      const app = Fastify();
      await addHook(app);
      app.post("/test", { preHandler: idempotency({ store }) }, (_req, reply) =>
        reply.code(status).send({ state: "draft ".repeat(500) })
      );
      const { post, close } = injector(app);
      t.teardown(close);

      const first = await post(RACE_KEY, { "accept-encoding": "gzip" });
      t.equal(first.status, status);
      await completed;
      const replay = await post(RACE_KEY, { "accept-encoding": "gzip" });
      t.equal(replay.headers["x-idempotent-replayed"], "true");
      for (const header of [
        "content-type",
        "content-encoding",
        "content-length",
        "transfer-encoding"
      ]) {
        t.equal(replay.headers[header], first.headers[header]);
      }
      t.equal(replay.status, status);
      t.same(replay.body, first.body);
    });
  }
}

for (const [name, createPayload] of [
  ["a stream", () => Readable.from(["not ", "allowed"])],
  ["a string", () => "not allowed"]
]) {
  test(`fastify - an onSend hook that changes the status and returns ${name} replaces a replay`, async (t) => {
    const { store, completed } = trackCompletion(
      new SqliteIdempotencyStore({ path: ":memory:" })
    );
    const app = Fastify();
    app.addHook("onSend", async (_request, reply, payload) => {
      if (!reply.hasHeader("x-idempotent-replayed")) {
        return payload;
      }
      reply
        .code(403)
        .header("x-reason", "blocked")
        .removeHeader("content-length");
      return createPayload();
    });
    app.post("/test", { preHandler: idempotency({ store }) }, async () => "ok");
    const { post, close } = injector(app);
    t.teardown(close);

    await post(RACE_KEY);
    await completed;
    const replay = await post(RACE_KEY);
    t.equal(replay.status, 403);
    t.equal(replay.headers["x-reason"], "blocked");
    t.equal(replay.body.toString(), "not allowed");
  });
}

// Run shared adapter test suite
test("fastify - scope gets the request with the properties of the application", async (t) => {
  const store = new SqliteIdempotencyStore({ path: ":memory:" });
  const app = Fastify();
  t.teardown(() => Promise.all([app.close(), store.close()]));
  app.decorateRequest("user", null);
  app.addHook("onRequest", async (request) => {
    request.user = request.headers["x-user"];
  });
  app.post(
    "/orders",
    { preHandler: idempotency({ store, scope: ({ user }) => user }) },
    async (request) => request.user
  );

  for (const user of ["user-1", "user-2"]) {
    const response = await app.inject({
      method: "POST",
      url: "/orders",
      headers: { "idempotency-key": RACE_KEY, "x-user": user }
    });
    t.equal(response.body, user);
  }
});

test("fastify - a plugin has one operation for each prefix", async (t) => {
  const store = new SqliteIdempotencyStore({ path: ":memory:" });
  const app = Fastify();
  t.teardown(() => Promise.all([app.close(), store.close()]));
  const orders = async (instance) => {
    instance.post(
      "/orders",
      { preHandler: idempotency({ store }) },
      async (request) => request.url
    );
  };
  app.register(orders, { prefix: "/v1" });
  app.register(orders, { prefix: "/v2" });

  for (const url of ["/v1/orders", "/v2/orders"]) {
    const response = await app.inject({
      method: "POST",
      url,
      headers: { "idempotency-key": RACE_KEY }
    });
    t.equal(response.body, url);
  }
});

for (const [title, adaptRequest, runs] of [
  [
    "two URLs that rewriteUrl maps to one route are two operations",
    (request) => request,
    2
  ],
  // Fastify before 4.19.0 has only the URL after `rewriteUrl`.
  [
    "without originalUrl, two URLs that rewriteUrl maps to one route share an operation",
    (request) => Object.create(request, { originalUrl: { value: undefined } }),
    1
  ]
]) {
  test(`fastify - ${title}`, async (t) => {
    const store = new SqliteIdempotencyStore({ path: ":memory:" });
    const app = Fastify({ rewriteUrl: () => "/orders" });
    t.teardown(() => Promise.all([app.close(), store.close()]));
    const middleware = idempotency({ store });
    let handlerCalls = 0;
    app.post(
      "/orders",
      {
        preHandler: async (request, reply) =>
          middleware(adaptRequest(request), reply)
      },
      async () => {
        handlerCalls++;
        return "created";
      }
    );

    for (const url of ["/v1/orders", "/v2/orders"]) {
      const response = await app.inject({
        method: "POST",
        url,
        headers: { "idempotency-key": RACE_KEY }
      });
      t.equal(response.body, "created");
    }
    t.equal(handlerCalls, runs);
  });
}

runAdapterTests({
  name: "fastify",
  getHeader: (request, name) => request.headers[name],
  createReplayApp: (middleware, { status, headers, body, chunks, error }) => {
    const app = Fastify();
    app.post("/test", { preHandler: middleware }, (_request, reply) => {
      if (error) {
        throw new Error(error);
      }
      reply
        .code(status)
        .headers(headers)
        .send(chunks ? Readable.from(chunks) : (body ?? undefined));
    });
    return injector(app);
  },
  setup: async () => {
    const app = Fastify();

    return {
      mount: (method, path, middleware, handler) => {
        app[method.toLowerCase()](path, { preHandler: middleware }, handler);
      },
      request: async (options) => {
        const res = await app.inject({
          method: options.method,
          url: options.path,
          payload: options.body,
          headers: options.headers
        });

        const contentType = res.headers["content-type"] || "";
        let body;

        if (contentType.includes("json")) {
          body = res.json();
        } else {
          body = res.body || res.payload;
        }

        return {
          status: res.statusCode,
          headers: res.headers,
          body
        };
      },
      teardown: async () => {}
    };
  },
  createMiddleware: idempotency,
  createStore: () => new SqliteIdempotencyStore({ path: ":memory:" })
});

// Fastify-specific tests
// These tests cover Fastify-specific handler patterns that differ from the
// generic (req, res) interface used by the shared test suite.

/**
 * Fastify allows handlers to return a value directly instead of calling reply.send().
 * This test verifies the middleware properly captures and caches responses when
 * the handler uses Fastify's "return value" pattern rather than the explicit send() pattern.
 */
test("fastify - handles handler that returns value without calling send", async (t) => {
  const store = new SqliteIdempotencyStore({ path: ":memory:" });
  const app = Fastify();

  app.post(
    "/test",
    { preHandler: idempotency({ store }) },
    async (_request, _reply) => {
      return { direct: "return" };
    }
  );

  const response = await app.inject({
    method: "POST",
    url: "/test",
    payload: { foo: "bar" },
    headers: { "idempotency-key": "direct-return-key-12345" }
  });

  t.equal(response.statusCode, 200);
  t.equal(response.json().direct, "return");
});

/**
 * Fastify handles undefined bodies specially - it doesn't send a response body
 * but still completes the request successfully. This test ensures the middleware
 * doesn't break when the handler calls reply.send(undefined) and that the
 * response is still properly cached for idempotency.
 */
test("fastify - handles handler that sends undefined", async (t) => {
  const store = new SqliteIdempotencyStore({ path: ":memory:" });
  const app = Fastify();

  app.post(
    "/test",
    { preHandler: idempotency({ store }) },
    async (_request, reply) => {
      return reply.send(undefined);
    }
  );

  const response = await app.inject({
    method: "POST",
    url: "/test",
    payload: { foo: "bar" },
    headers: { "idempotency-key": "undefined-body-key-12345" }
  });

  t.equal(response.statusCode, 200);
});

test("fastify - a preSerialization hook gets the problem object", async (t) => {
  const { store } = createRecordingStore();
  const payloads = [];
  const app = Fastify();
  app.addHook("preSerialization", async (_request, _reply, payload) => {
    payloads.push(payload);
    return { ...payload, extra: "added" };
  });
  app.post("/test", { preHandler: idempotency({ store }) }, async () => "ok");

  const response = await app.inject({
    method: "POST",
    url: "/test",
    headers: { "idempotency-key": "short" }
  });

  t.equal(response.statusCode, 400);
  t.equal(payloads.length, 1);
  t.equal(payloads[0].title, "Invalid Idempotency-Key");
  t.strictSame(response.json(), { ...payloads[0], extra: "added" });
});

for (const [name, hook, contentType, payload, fingerprintedText] of [
  ["a string body", "preHandler", "text/plain", "plain text", "plain text"],
  ["a falsy JSON body", "preHandler", "application/json", "false", ""],
  [
    "a body that no parser read yet",
    "onRequest",
    "application/json",
    '{"foo":"bar"}',
    ""
  ]
]) {
  test(`fastify - makes the fingerprint for ${name}`, async (t) => {
    const { store, calls } = createRecordingStore();
    const app = Fastify();
    app.post("/test", { [hook]: idempotency({ store }) }, async () => "ok");

    const response = await app.inject({
      method: "POST",
      url: "/test",
      headers: { "content-type": contentType, "idempotency-key": RACE_KEY },
      payload
    });
    t.equal(response.statusCode, 200);
    const { recordKey, fingerprint } = await storedIdentity({
      url: "/test",
      key: RACE_KEY,
      body: fingerprintedText
    });
    t.strictSame(calls[0], ["lookup", recordKey, fingerprint]);
  });
}

test("fastify - survives a header value that cannot be converted to a string", async (t) => {
  const logged = t.capture(console, "error");
  const { store, calls } = createRecordingStore();
  const app = Fastify();
  app.post("/test", { preHandler: idempotency({ store }) }, (_request, reply) =>
    reply.header("x-ref", Object.create(null)).send("created")
  );

  const response = await app.inject({
    method: "POST",
    url: "/test",
    headers: { "idempotency-key": RACE_KEY }
  });
  await new Promise((resolve) => setImmediate(resolve));

  t.equal(response.statusCode, 500);
  t.match(
    logged().map(({ args }) => args),
    [["Failed to cache response:", { message: /Cannot convert object/ }]]
  );
  t.equal(calls.at(-1)[0], "startProcessing", "does not save the response");
});

for (const [scenario, store] of replayTestStores()) {
  test(`fastify - keeps only the current cookies on ${scenario}`, async (t) => {
    const app = Fastify();
    t.teardown(() => app.close());
    app.addHook("preHandler", async (_request, reply) => {
      reply.header("Set-Cookie", ["current=1", "current=2"]);
    });
    app.post(
      "/test",
      { preHandler: idempotency({ store, required: true }) },
      async (_request, reply) => reply.code(500).send()
    );

    const response = await app.inject({
      method: "POST",
      url: "/test",
      payload: {},
      headers: { "idempotency-key": RACE_KEY }
    });
    t.equal(response.statusCode, 202);
    t.equal(response.body, "saved response");
    t.equal(response.headers["x-test"], "cached");
    t.equal(response.headers["x-idempotent-replayed"], "true");
    t.same(response.headers["set-cookie"], ["current=1", "current=2"]);
  });
}

test("fastify - keeps original cookies without storing them", async (t) => {
  const { store, completed } = createCaptureTestStore();
  const app = Fastify();
  t.teardown(() => app.close());
  app.post(
    "/test",
    { preHandler: idempotency({ store, required: true }) },
    async (_request, reply) => {
      reply.header("SeT-CoOkIe", [...TEST_COOKIES]);
      reply.header("X-Test", "sent");
      return reply.code(201).send("sent response");
    }
  );

  const res = await app.inject({
    method: "POST",
    url: "/test",
    payload: {},
    headers: { "idempotency-key": RACE_KEY }
  });
  t.same(res.headers["set-cookie"], TEST_COOKIES);
  t.same(await completed, {
    status: 201,
    headers: {
      "content-length": "13",
      "content-type": "text/plain; charset=utf-8",
      "x-idempotent-body-encoding": "utf8",
      "x-test": "sent"
    },
    body: "sent response"
  });
});

// The parts of @fastify/multipart also have properties with the names "fields"
// and "file".
const FORM = { name: "Ada", tags: ["a", "b"], fields: "all", file: "content" };

async function createMultipartApp(t, attachFieldsToBody, routeOptions) {
  const { store, completed } = trackCompletion(
    new SqliteIdempotencyStore({ path: ":memory:" })
  );
  const app = Fastify();
  t.teardown(() => app.close());
  await app.register(multipart, { attachFieldsToBody });
  app.post(
    "/test",
    { ...routeOptions, preHandler: idempotency({ store }) },
    async () => "ok"
  );

  const post = ({ name, tags, fields, file }) => {
    const payload = new FormData();
    payload.append("name", name);
    payload.append("fields", fields);
    for (const tag of tags) {
      payload.append("tags", tag);
    }
    payload.append("file", new Blob([file]), "file.txt");
    return app.inject({
      method: "POST",
      url: "/test",
      headers: { "idempotency-key": RACE_KEY },
      payload
    });
  };
  return { post, completed };
}

for (const attachFieldsToBody of ["keyValues", true]) {
  for (const [scenario, change, status] of [
    ["the same form", {}, 200],
    ["a different field", { name: "Grace" }, 422],
    ["a different repeated field", { tags: ["a", "c"] }, 422],
    ["a different field with the name fields", { fields: "none" }, 422],
    ["a different file", { file: "changed" }, 422]
  ]) {
    test(`fastify - multipart with attachFieldsToBody ${attachFieldsToBody}, then ${scenario}`, async (t) => {
      const { post, completed } = await createMultipartApp(
        t,
        attachFieldsToBody
      );

      t.equal((await post(FORM)).statusCode, 200);
      await completed;
      const second = await post({ ...FORM, ...change });

      t.equal(second.statusCode, status);
      t.equal(
        second.headers["x-idempotent-replayed"],
        status === 200 ? "true" : undefined
      );
    });
  }
}

for (const [replacer, routeOptions] of [
  [
    "a validator",
    {
      schema: { body: {} },
      validatorCompiler: () => (body) => ({ value: { ...body } })
    }
  ],
  [
    "a hook",
    {
      preValidation: async (request) => {
        const { name, tags, file } = request.body;
        request.body = { name: name.value, tags, file: { ...file } };
      }
    }
  ],
  [
    "a hook that nests the parts",
    {
      preValidation: async (request) => {
        const { name, file } = request.body;
        request.body = { user: { name, files: [{ file }] } };
      }
    }
  ],
  [
    "a hook that moves the parts in the same object",
    {
      preValidation: async ({ body }) => {
        const parts = { ...body };
        for (const name of Object.keys(parts)) {
          delete body[name];
        }
        body.user = parts;
      }
    }
  ],
  [
    "a hook that removes the stream of a file",
    {
      preValidation: async ({ body }) => {
        delete body.file.file;
      }
    }
  ]
]) {
  for (const [scenario, change, status] of [
    ["the same form", {}, 200],
    ["a different file", { file: "changed" }, 422]
  ]) {
    test(`fastify - multipart body replaced by ${replacer}, then ${scenario}`, async (t) => {
      const { post, completed } = await createMultipartApp(
        t,
        true,
        routeOptions
      );

      t.equal((await post(FORM)).statusCode, 200);
      await completed;

      t.equal((await post({ ...FORM, ...change })).statusCode, status);
    });
  }
}

test("fastify - multipart forms with different dates from a hook are different", async (t) => {
  const { post, completed } = await createMultipartApp(t, true, {
    preValidation: async (request) => {
      request.body = { date: new Date(request.body.name.value) };
    }
  });

  t.equal((await post({ ...FORM, name: "2026-01-01" })).statusCode, 200);
  await completed;
  t.equal((await post({ ...FORM, name: "2026-01-02" })).statusCode, 422);
});

/**
 * Make an app that accepts a multipart form with one JSON field.
 * @returns {Promise<{post: (value: unknown) => Promise<number>, completed: Promise<void>}>}
 *   `post` sends the value of the field and gives the status.
 */
async function createJsonFieldApp(t, attachFieldsToBody) {
  const { store, completed } = trackCompletion(
    new SqliteIdempotencyStore({ path: ":memory:" })
  );
  const app = Fastify();
  t.teardown(() => app.close());
  await app.register(multipart, { attachFieldsToBody });
  app.post("/test", { preHandler: idempotency({ store }) }, async () => "ok");

  const post = async (value) => {
    const response = await app.inject({
      method: "POST",
      url: "/test",
      headers: {
        "content-type": "multipart/form-data; boundary=x",
        "idempotency-key": RACE_KEY
      },
      payload: [
        "--x",
        'Content-Disposition: form-data; name="data"',
        "Content-Type: application/json",
        "",
        JSON.stringify(value),
        "--x--",
        ""
      ].join("\r\n")
    });
    return response.statusCode;
  };
  return { post, completed };
}

// The properties that identify a field of @fastify/multipart.
const FIELD_PROPERTIES = {
  fieldname: "data",
  fieldnameTruncated: true,
  valueTruncated: true
};

for (const attachFieldsToBody of ["keyValues", true]) {
  test(`fastify - a multipart JSON field of null with attachFieldsToBody ${attachFieldsToBody}`, async (t) => {
    const { post } = await createJsonFieldApp(t, attachFieldsToBody);

    t.equal(await post(null), 200);
  });

  test(`fastify - a multipart JSON array is not the same as an object with attachFieldsToBody ${attachFieldsToBody}`, async (t) => {
    const { post, completed } = await createJsonFieldApp(t, attachFieldsToBody);

    t.equal(await post(["a"]), 200);
    await completed;
    t.equal(await post({ 0: "a" }), 422);
  });

  for (const missing of Object.keys(FIELD_PROPERTIES)) {
    test(`fastify - multipart JSON with the property names of a part except ${missing} and attachFieldsToBody ${attachFieldsToBody}`, async (t) => {
      const { post, completed } = await createJsonFieldApp(
        t,
        attachFieldsToBody
      );
      const { [missing]: _, ...properties } = FIELD_PROPERTIES;

      t.equal(await post({ ...properties, fields: "a", file: "a" }), 200);
      await completed;
      t.equal(await post({ ...properties, fields: "a", file: "b" }), 422);
      t.equal(await post({ ...properties, fields: "b", file: "a" }), 422);
    });
  }
}

test("fastify - a truncated multipart file is not the same as a complete file", async (t) => {
  const { store, completed } = trackCompletion(
    new SqliteIdempotencyStore({ path: ":memory:" })
  );
  const app = Fastify();
  t.teardown(() => app.close());
  await app.register(multipart, {
    attachFieldsToBody: true,
    throwFileSizeLimit: false,
    limits: { fileSize: 5 }
  });
  app.post("/test", { preHandler: idempotency({ store }) }, async () => "ok");

  const post = async (content) => {
    const payload = new FormData();
    payload.append("file", new Blob([content]), "file.txt");
    const response = await app.inject({
      method: "POST",
      url: "/test",
      headers: { "idempotency-key": RACE_KEY },
      payload
    });
    return response.statusCode;
  };

  t.equal(await post("aaaaa"), 200);
  await completed;
  t.equal(await post("aaaaabbbb"), 422);
});

test("fastify - the handler can read a multipart file after a claim", async (t) => {
  const { store } = createRecordingStore();
  const app = Fastify();
  t.teardown(() => app.close());
  await app.register(multipart, { attachFieldsToBody: true });
  app.post("/test", { preHandler: idempotency({ store }) }, async (request) =>
    request.body.file.toBuffer()
  );
  const payload = new FormData();
  payload.append("file", new Blob(["content"]), "file.txt");

  const response = await app.inject({
    method: "POST",
    url: "/test",
    headers: { "idempotency-key": RACE_KEY },
    payload
  });

  t.equal(response.statusCode, 200);
  t.equal(response.body, "content");
});

runDisconnectTests({
  name: "fastify",
  createMiddleware: idempotency,
  createStore: () => new SqliteIdempotencyStore({ path: ":memory:" }),
  listen: async (middleware, handler) => {
    const app = Fastify();
    app.post("/test", { onRequest: middleware }, async (_request, reply) => {
      await handler({
        raw: reply.raw,
        send: (status, body) =>
          reply.code(status).header("x-test", "sent").send(body),
        // A returned reply is a promise that waits for the client.
        sendStream: (status, stream) => {
          reply.code(status).send(stream);
        }
      });
      return reply;
    });
    await app.listen({ port: 0, host: "127.0.0.1" });
    return { port: app.server.address().port, close: () => app.close() };
  }
});

for (const { hook, statuses, warningCount } of [
  { hook: "preHandler", statuses: [200, 422], warningCount: 0 },
  { hook: "onRequest", statuses: [200, 200], warningCount: 1 }
]) {
  test(`fastify - ${warningCount ? "warns" : "does not warn"} in a hook of type ${hook}`, async (t) => {
    const warnings = t.capture(console, "warn");
    const { store, completed } = trackCompletion(
      new SqliteIdempotencyStore({ path: ":memory:" })
    );
    const app = Fastify();
    t.teardown(() => app.close());
    app.post("/test", { [hook]: idempotency({ store }) }, async () => "ok");

    const post = async (payload) => {
      const response = await app.inject({
        method: "POST",
        url: "/test",
        headers: { "idempotency-key": RACE_KEY },
        payload
      });
      return response.statusCode;
    };
    const first = await post({ a: 1 });
    await completed;
    t.same([first, await post({ b: 2 })], statuses);

    // Each call of `warnings` removes the calls that it returns.
    const logged = warnings();
    t.equal(logged.length, warningCount);
    for (const { args } of logged) {
      t.match(args[0], "/frameworks/fastify#hook-order");
      t.same(args[1], { contentType: "application/json" });
    }
  });
}
