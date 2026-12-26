import { Hono } from "hono";
import { test } from "tap";
import { runAdapterTests } from "../../core/tests/framework-adapter-suite.js";
import { idempotency } from "./index.js";
import { generateFingerprint } from "@idempot/core";
import { SqliteIdempotencyStore } from "@idempot/sqlite-store";
import {
  createRaceStubStore,
  RACE_KEY
} from "../../core/tests/race-store-helper.js";
import {
  createCaptureTestStore,
  createRecordingStore,
  createSlowCompleteStore,
  TEST_COOKIES,
  replayTestStores
} from "../../core/tests/replay-test-stores.js";

// Content negotiation tests
test("hono - returns markdown format when Accept: text/markdown", async (t) => {
  const store = new SqliteIdempotencyStore({ path: ":memory:" });
  const app = new Hono();
  const middleware = idempotency({ store, required: true });
  app.post("/test", middleware, (c) => c.json({ ok: true }));

  const res = await app.request("http://localhost/test", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "text/markdown"
    },
    body: JSON.stringify({})
  });

  const body = await res.text();

  t.equal(res.status, 400, "should return 400");
  t.ok(
    res.headers.get("content-type").includes("text/markdown"),
    "should return markdown content type"
  );
  t.ok(body.includes("---"), "should have YAML frontmatter");

  await store.close();
});

test("hono - returns JSON format when Accept: application/json", async (t) => {
  const store = new SqliteIdempotencyStore({ path: ":memory:" });
  const app = new Hono();
  const middleware = idempotency({ store, required: true });
  app.post("/test", middleware, (c) => c.json({ ok: true }));

  const res = await app.request("http://localhost/test", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json"
    },
    body: JSON.stringify({})
  });

  const contentType = res.headers.get("content-type") || "";
  const isJson =
    contentType.includes("application/json") ||
    contentType.includes("application/problem+json");
  const body = isJson ? await res.json() : await res.text();

  t.equal(res.status, 400, "should return 400");
  t.ok(
    contentType.includes("application/json"),
    "should return JSON content type"
  );
  t.ok(body.type, "should have type field in JSON body");

  await store.close();
});

// --- Lost-race reroute: startProcessing throws IdempotencyKeyExistsError ---

test("hono - lost race with winner still processing returns 409", async (t) => {
  const store = createRaceStubStore({
    secondLookup: { status: "processing" }
  });
  const app = new Hono();
  const middleware = idempotency({ store, required: true });
  app.post("/test", middleware, (c) => c.json({ ok: true }));

  const res = await app.request("http://localhost/test", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Idempotency-Key": RACE_KEY
    },
    body: JSON.stringify({})
  });

  t.equal(res.status, 409, "loser should get 409 conflict");
  const body = await res.json();
  t.match(body.type, /#section-2\.6$/, "conflict references spec section 2.6");
  t.equal(body.retryable, true, "concurrent conflict is retryable");
});

test("hono - lost race with winner complete replays cached response 200", async (t) => {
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
  const app = new Hono();
  const middleware = idempotency({ store, required: true });
  app.post("/test", middleware, (c) => c.json({ ok: true }));

  const res = await app.request("http://localhost/test", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Idempotency-Key": RACE_KEY
    },
    body: JSON.stringify({})
  });

  t.equal(res.status, 200, "loser should get 200 replay");
  t.equal(await res.text(), '{"winner":true}', "replays winner body");
});

for (const [scenario, store] of replayTestStores()) {
  test(`hono - keeps only the current cookies on ${scenario}`, async (t) => {
    const app = new Hono();
    app.use("/test", async (c, next) => {
      c.header("Set-Cookie", "current=1");
      c.header("Set-Cookie", "current=2", { append: true });
      await next();
    });
    app.post("/test", idempotency({ store, required: true }), (c) =>
      c.body(null, 500)
    );

    const res = await app.request("/test", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": RACE_KEY
      },
      body: "{}"
    });
    t.equal(res.status, 202);
    t.equal(await res.text(), "saved response");
    t.equal(res.headers.get("x-test"), "cached");
    t.equal(res.headers.get("x-idempotent-replayed"), "true");
    t.same(res.headers.getSetCookie(), ["current=1", "current=2"]);
  });
}

test("hono - keeps original cookies without storing them", async (t) => {
  const { store, completed } = createCaptureTestStore();
  const app = new Hono();
  app.post("/test", idempotency({ store, required: true }), (c) => {
    for (const cookie of TEST_COOKIES) {
      c.header("SeT-CoOkIe", cookie, { append: true });
    }
    return c.body("sent response", 201, {
      "Content-Type": "text/plain",
      "X-Test": "sent"
    });
  });

  const res = await app.request("/test", {
    method: "POST",
    headers: { "idempotency-key": RACE_KEY },
    body: "{}"
  });
  t.same(res.headers.getSetCookie(), TEST_COOKIES);
  t.same(await completed, {
    status: 201,
    headers: {
      "content-type": "text/plain",
      "x-idempotent-body-encoding": "utf8",
      "x-test": "sent"
    },
    body: "sent response"
  });
});

test("hono - lost race re-lookup finds no record returns 409", async (t) => {
  const store = createRaceStubStore({ secondLookup: null });
  const app = new Hono();
  const middleware = idempotency({ store, required: true });
  app.post("/test", middleware, (c) => c.json({ ok: true }));

  const res = await app.request("http://localhost/test", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Idempotency-Key": RACE_KEY
    },
    body: JSON.stringify({})
  });

  t.equal(res.status, 409, "no-record re-lookup returns 409 per KTD2");
});

test("hono - lost race re-lookup throws returns 503", async (t) => {
  const store = createRaceStubStore({
    secondLookup: null,
    relookupError: new Error("connection refused")
  });
  const app = new Hono();
  const middleware = idempotency({ store, required: true });
  app.post("/test", middleware, (c) => c.json({ ok: true }));

  const res = await app.request("http://localhost/test", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Idempotency-Key": RACE_KEY
    },
    body: JSON.stringify({})
  });

  t.equal(res.status, 503, "re-lookup failure stays a 503");
});

test("hono - non-key-exists error from startProcessing stays 503", async (t) => {
  const store = createRaceStubStore({
    secondLookup: null,
    startError: new Error("connection refused")
  });
  const app = new Hono();
  const middleware = idempotency({ store, required: true });
  app.post("/test", middleware, (c) => c.json({ ok: true }));

  const res = await app.request("http://localhost/test", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Idempotency-Key": RACE_KEY
    },
    body: JSON.stringify({})
  });

  t.equal(res.status, 503, "unrelated store error stays a 503");
});

/** A request with a body that shows if the adapter read it. */
function requestWithBody({ method = "POST", key, body = "{}" }) {
  return new Request("http://localhost/test", {
    method,
    headers: key === undefined ? {} : { "Idempotency-Key": key },
    body,
    duplex: "half"
  });
}

for (const [name, request, bodyUsed] of [
  ["reads the body for a valid key", { key: RACE_KEY }, true],
  ["does not read the body for an invalid key", { key: "short" }, false],
  ["does not read the body without an optional key", {}, false],
  [
    "does not read the body for a method that is not protected",
    { method: "PUT", key: RACE_KEY },
    false
  ]
]) {
  test(`hono - ${name}`, async (t) => {
    const { store } = createRecordingStore();
    const app = new Hono();
    app.all("/test", idempotency({ store, required: false }), (c) =>
      c.body(null)
    );

    const req = requestWithBody(request);
    await app.request(req);
    t.equal(req.bodyUsed, bodyUsed);
  });
}

for (const [name, body] of [
  ["a text body", " plain text\n"],
  ["an empty body", ""],
  ["a falsy JSON body", "false"]
]) {
  test(`hono - makes the fingerprint for ${name}`, async (t) => {
    const { store, calls } = createRecordingStore();
    const app = new Hono();
    app.post("/test", idempotency({ store }), (c) => c.body(null));

    await app.request(requestWithBody({ key: RACE_KEY, body }));
    t.strictSame(calls[0], [
      "lookup",
      RACE_KEY,
      await generateFingerprint(body)
    ]);
  });
}

test("hono - different binary bodies have the same fingerprint", async (t) => {
  const { store, calls } = createRecordingStore();
  const app = new Hono();
  app.post("/test", idempotency({ store }), (c) => c.body(null));

  for (const hex of ["08c801", "08c901"]) {
    const body = Buffer.from(hex, "hex");
    await app.request(requestWithBody({ key: RACE_KEY, body }));
  }
  const [first, second] = calls
    .filter(([method]) => method === "lookup")
    .map(([, , fingerprint]) => fingerprint);
  t.type(first, "string");
  t.equal(first, second);
});

test("hono - the handler gets the bytes of a binary body", async (t) => {
  const { store } = createRecordingStore();
  const app = new Hono();
  app.post("/test", idempotency({ store }), async (c) =>
    c.text(Buffer.from(await c.req.arrayBuffer()).toString("hex"))
  );

  const body = Buffer.from("fffe0080", "hex");
  const res = await app.request(requestWithBody({ key: RACE_KEY, body }));
  t.equal(await res.text(), "efbfbdefbfbd00efbfbd");
});

test("hono - an error from the body stream reaches the framework", async (t) => {
  const { store, calls } = createRecordingStore();
  const bodyError = new Error("body failed");
  const errors = [];
  const app = new Hono();
  app.onError((error, c) => {
    errors.push(error);
    return c.body(null, 500);
  });
  app.post("/test", idempotency({ store }), (c) => c.body(null));

  const body = new ReadableStream({
    pull: (controller) => controller.error(bodyError)
  });
  await app.request(requestWithBody({ key: RACE_KEY, body }));

  t.equal(errors.length, 1);
  t.equal(errors[0], bodyError);
  t.strictSame(calls, []);
});

test("hono - the response waits for the store", async (t) => {
  const { store, completeCalled, release } = createSlowCompleteStore();
  const app = new Hono();
  app.post("/test", idempotency({ store }), (c) => c.text("created", 201));

  let isSent = false;
  const response = app.request(requestWithBody({ key: RACE_KEY }));
  const sent = Promise.resolve(response).then(() => {
    isSent = true;
  });
  await completeCalled;
  await new Promise((resolve) => setImmediate(resolve));
  t.equal(isSent, false);

  release();
  await sent;
  t.equal((await response).status, 201);
});

// Run shared adapter test suite
runAdapterTests({
  name: "hono",
  createReplayApp: (middleware, { status, headers, body, chunks, error }) => {
    const app = new Hono();
    app.onError((err, c) => c.text(err.message, 500));
    app.post("/test", middleware, (c) => {
      if (error) {
        throw new Error(error);
      }
      return c.body(
        chunks ? ReadableStream.from(chunks) : body,
        status,
        headers
      );
    });
    return {
      post: async (key) => {
        const res = await app.request("/test", {
          method: "POST",
          headers: { "Idempotency-Key": key }
        });
        return {
          status: res.status,
          headers: Object.fromEntries(res.headers),
          body: Buffer.from(await res.arrayBuffer())
        };
      },
      close: () => {}
    };
  },
  setup: async () => {
    const app = new Hono();

    return {
      mount: (method, path, middleware, handler) => {
        // Wrap generic handler to work with Hono's context API
        app[method.toLowerCase()](path, middleware, async (c) => {
          // Create req-like object with body property
          const contentType = c.req.header("content-type") || "";
          let body;
          if (contentType.includes("application/json")) {
            try {
              body = await c.req.json();
            } catch {
              body = undefined;
            }
          } else {
            try {
              body = await c.req.text();
            } catch {
              body = undefined;
            }
          }
          const req = { body };

          // Create a res-like object for the generic handler
          const res = {
            send: (data) => {
              if (typeof data === "string") {
                return c.body(data);
              }
              return c.json(data);
            }
          };

          return handler(req, res);
        });
      },
      request: async (options) => {
        const url = new URL(options.path, "http://localhost");
        const headers = new Headers(options.headers);

        const res = await app.request(url.toString(), {
          method: options.method,
          headers,
          body: options.body ? JSON.stringify(options.body) : options.body
        });

        const contentType = res.headers.get("content-type") || "";
        let body;

        if (contentType.includes("json")) {
          body = await res.json();
        } else {
          const text = await res.text();
          body = text ? text : undefined;
        }

        return {
          status: res.status,
          headers: Object.fromEntries(res.headers.entries()),
          body
        };
      },
      teardown: async () => {}
    };
  },
  createMiddleware: (options) => idempotency(options),
  createStore: () => new SqliteIdempotencyStore({ path: ":memory:" })
});
