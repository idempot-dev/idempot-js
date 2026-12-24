import { test } from "tap";
import compress from "@fastify/compress";
import Fastify from "fastify";
import { Readable } from "node:stream";
import { gunzipSync } from "node:zlib";
import { runAdapterTests } from "../../core/tests/framework-adapter-suite.js";
import { idempotency } from "./index.js";
import { SqliteIdempotencyStore } from "@idempot/sqlite-store";
import {
  createRaceStubStore,
  RACE_KEY
} from "../../core/tests/race-store-helper.js";
import {
  createCaptureTestStore,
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
    // The replay is not compressed, but it has the stored Content-Encoding.
    if (first === "gzip") t.equal(replay.body.toString(), text);
    else t.equal(decode(replay), text);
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

test("fastify - an error from an onSend hook replaces a replay", async (t) => {
  const { store, completed } = trackCompletion(
    new SqliteIdempotencyStore({ path: ":memory:" })
  );
  let fail = false;
  const app = Fastify();
  app.addHook("onSend", async () => {
    if (!fail) return;
    fail = false;
    throw new Error("hook failed");
  });
  app.post("/test", { preHandler: idempotency({ store }) }, async () => "ok");
  const { post, close } = injector(app);
  t.teardown(close);

  await post(RACE_KEY);
  await completed;
  fail = true;
  const replay = await post(RACE_KEY);
  t.equal(replay.status, 500);
  t.match(replay.body.toString(), /hook failed/);
});

// Run shared adapter test suite
runAdapterTests({
  name: "fastify",
  replayDefects: {
    "binary data": { body: /^{"type":"Buffer","data":\[137,80/ },
    "text with a byte order mark": {
      body: /^{"type":"Buffer","data":\[239,187,191/
    },
    "text without a charset": { body: /^{"_events"/ },
    "a stream of text": { body: /^{"_events"/ },
    "a stream of binary data": { body: /^{"_events"/ },
    "a stream without a content type": {
      contentType: "text/plain; charset=utf-8",
      body: /^{"_events"/
    },
    "an empty body": { contentType: "text/plain; charset=utf-8" },
    "an error from the handler": { status: 500, body: /^{}$/ }
  },
  createReplayApp: (middleware, { status, headers, body, chunks, error }) => {
    const app = Fastify();
    app.post("/test", { preHandler: middleware }, (_request, reply) => {
      if (error) throw new Error(error);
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
  createMiddleware: (options) => idempotency(options),
  createStore: () => new SqliteIdempotencyStore({ path: ":memory:" })
});

// Content negotiation tests
test("fastify - returns markdown format when Accept: text/markdown", async (t) => {
  const store = new SqliteIdempotencyStore({ path: ":memory:" });
  const app = Fastify();

  app.post(
    "/test",
    { preHandler: idempotency({ store, required: true }) },
    async (_request, _reply) => {
      return { ok: true };
    }
  );

  const response = await app.inject({
    method: "POST",
    url: "/test",
    payload: {},
    headers: {
      "Content-Type": "application/json",
      Accept: "text/markdown"
    }
  });

  t.equal(response.statusCode, 400, "should return 400");
  t.ok(
    response.headers["content-type"].includes("text/markdown"),
    "should return markdown content type"
  );
  t.ok(response.body.includes("---"), "should have YAML frontmatter");

  await store.close();
});

test("fastify - returns JSON format when Accept: application/json", async (t) => {
  const store = new SqliteIdempotencyStore({ path: ":memory:" });
  const app = Fastify();

  app.post(
    "/test",
    { preHandler: idempotency({ store, required: true }) },
    async (_request, _reply) => {
      return { ok: true };
    }
  );

  const response = await app.inject({
    method: "POST",
    url: "/test",
    payload: {},
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json"
    }
  });

  const contentType = response.headers["content-type"] || "";
  const isJson =
    contentType.includes("application/json") ||
    contentType.includes("application/problem+json");
  const body = isJson ? response.json() : response.body;

  t.equal(response.statusCode, 400, "should return 400");
  t.ok(
    contentType.includes("application/json"),
    "should return JSON content type"
  );
  t.ok(body.type, "should have type field in JSON body");

  await store.close();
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

// --- Lost-race reroute: startProcessing throws IdempotencyKeyExistsError ---

test("fastify - lost race with winner still processing returns 409", async (t) => {
  const store = createRaceStubStore({
    secondLookup: { status: "processing" }
  });
  const app = Fastify();

  app.post(
    "/test",
    { preHandler: idempotency({ store, required: true }) },
    async () => {
      return { ok: true };
    }
  );

  const response = await app.inject({
    method: "POST",
    url: "/test",
    payload: {},
    headers: {
      "Content-Type": "application/json",
      "idempotency-key": RACE_KEY
    }
  });

  t.equal(response.statusCode, 409, "loser should get 409 conflict");
  t.match(
    response.json().type,
    /#section-2\.6$/,
    "conflict references spec section 2.6"
  );
});

test("fastify - lost race with winner complete replays cached response 200", async (t) => {
  const store = createRaceStubStore({
    secondLookup: {
      status: "complete",
      response: {
        status: 200,
        headers: { "content-type": "application/json" },
        body: '{"winner":true}'
      }
    }
  });
  const app = Fastify();

  app.post(
    "/test",
    { preHandler: idempotency({ store, required: true }) },
    async () => {
      return { ok: true };
    }
  );

  const response = await app.inject({
    method: "POST",
    url: "/test",
    payload: {},
    headers: {
      "Content-Type": "application/json",
      "idempotency-key": RACE_KEY
    }
  });

  t.equal(response.statusCode, 200, "loser should get 200 replay");
  t.equal(response.body, '{"winner":true}', "replays winner body");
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
      "x-test": "sent"
    },
    body: "sent response"
  });
});

test("fastify - lost race re-lookup finds no record returns 409", async (t) => {
  const store = createRaceStubStore({ secondLookup: null });
  const app = Fastify();

  app.post(
    "/test",
    { preHandler: idempotency({ store, required: true }) },
    async () => {
      return { ok: true };
    }
  );

  const response = await app.inject({
    method: "POST",
    url: "/test",
    payload: {},
    headers: {
      "Content-Type": "application/json",
      "idempotency-key": RACE_KEY
    }
  });

  t.equal(response.statusCode, 409, "no-record re-lookup returns 409 per KTD2");
});

test("fastify - lost race re-lookup throws returns 503", async (t) => {
  const store = createRaceStubStore({
    secondLookup: null,
    relookupError: new Error("connection refused")
  });
  const app = Fastify();

  app.post(
    "/test",
    { preHandler: idempotency({ store, required: true }) },
    async () => {
      return { ok: true };
    }
  );

  const response = await app.inject({
    method: "POST",
    url: "/test",
    payload: {},
    headers: {
      "Content-Type": "application/json",
      "idempotency-key": RACE_KEY
    }
  });

  t.equal(response.statusCode, 503, "re-lookup failure stays a 503");
});

test("fastify - non-key-exists error from startProcessing stays 503", async (t) => {
  const store = createRaceStubStore({
    secondLookup: null,
    startError: new Error("connection refused")
  });
  const app = Fastify();

  app.post(
    "/test",
    { preHandler: idempotency({ store, required: true }) },
    async () => {
      return { ok: true };
    }
  );

  const response = await app.inject({
    method: "POST",
    url: "/test",
    payload: {},
    headers: {
      "Content-Type": "application/json",
      "idempotency-key": RACE_KEY
    }
  });

  t.equal(response.statusCode, 503, "unrelated store error stays a 503");
});
