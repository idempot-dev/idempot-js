import { Hono } from "hono";
import { test } from "tap";
import { runAdapterTests } from "../../core/tests/framework-adapter-suite.js";
import { idempotency } from "./index.js";
import { storedIdentity } from "../../core/tests/stored-identity.js";
import { SqliteIdempotencyStore } from "@idempot/sqlite-store";
import { RACE_KEY } from "../../core/tests/race-store-helper.js";
import {
  createCaptureTestStore,
  createRecordingStore,
  createSlowCompleteStore,
  TEST_COOKIES,
  replayTestStores
} from "../../core/tests/replay-test-stores.js";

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

function requestWithBody({ method = "POST", key, body = "{}" }) {
  return new Request("http://localhost/test", {
    method,
    headers: key === undefined ? {} : { "Idempotency-Key": key },
    body,
    duplex: "half"
  });
}

for (const [name, request, isRead] of [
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

    let wasRead = false;
    const body = new ReadableStream(
      {
        pull: (controller) => {
          wasRead = true;
          controller.close();
        }
      },
      { highWaterMark: 0 }
    );
    await app.request(requestWithBody({ ...request, body }));
    t.equal(wasRead, isRead);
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
    const { recordKey, fingerprint } = await storedIdentity({
      url: "/test",
      key: RACE_KEY,
      body
    });
    t.strictSame(calls[0], ["lookup", recordKey, fingerprint]);
  });
}

test("hono - different binary bodies have different fingerprints", async (t) => {
  const { store, calls } = createRecordingStore();
  const app = new Hono();
  app.post("/test", idempotency({ store }), (c) => c.body(null));

  for (const hex of ["08c801", "08c901"]) {
    const body = Buffer.from(hex, "hex");
    await app.request(requestWithBody({ key: RACE_KEY, body }));
  }
  const [first, second] = calls
    .filter(([method]) => method === "startProcessing")
    .map(([, , fingerprint]) => fingerprint);
  t.type(first, "string");
  t.not(first, second);
});

test("hono - the handler gets the bytes of a binary body", async (t) => {
  const { store } = createRecordingStore();
  const app = new Hono();
  app.post("/test", idempotency({ store }), async (c) =>
    c.text(Buffer.from(await c.req.arrayBuffer()).toString("hex"))
  );

  const body = Buffer.from("fffe0080", "hex");
  const res = await app.request(requestWithBody({ key: RACE_KEY, body }));
  t.equal(await res.text(), "fffe0080");
});

test("hono - the handler gets a body that an earlier middleware read", async (t) => {
  const { store, calls } = createRecordingStore();
  const app = new Hono();
  app.use(async (c, next) => {
    await c.req.text();
    await next();
  });
  app.post("/test", idempotency({ store }), async (c) =>
    c.text(await c.req.text())
  );

  const body = '{"a":1}';
  const res = await app.request(requestWithBody({ key: RACE_KEY, body }));
  t.equal(await res.text(), body);
  const { recordKey, fingerprint } = await storedIdentity({
    url: "/test",
    key: RACE_KEY,
    body
  });
  t.strictSame(calls[0], ["lookup", recordKey, fingerprint]);
});

test("hono - each mounted application gets the body behind the middleware", async (t) => {
  const store = new SqliteIdempotencyStore({ path: ":memory:" });
  t.teardown(() => store.close());
  const app = new Hono();
  app.use(idempotency({ store }));
  for (const prefix of ["/v1", "/v2"]) {
    const inner = new Hono();
    inner.post("/orders", async (c) =>
      c.text(`${prefix} got ${await c.req.text()}`)
    );
    app.mount(prefix, inner.fetch);
  }

  for (const prefix of ["/v1", "/v2"]) {
    const res = await app.request(`${prefix}/orders`, {
      method: "POST",
      headers: { "Idempotency-Key": RACE_KEY },
      body: '{"a":1}'
    });
    t.equal(res.status, 200);
    t.equal(await res.text(), `${prefix} got {"a":1}`);
  }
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
for (const [title, install, expected] of [
  [
    "app.route() gives each prefix its own operation",
    (app, prefix, orders) => app.route(prefix, orders),
    ["/v1/orders", "/v2/orders"]
  ],
  // The inner application gets the URL without the prefix.
  [
    "two prefixes of app.mount() share an operation",
    (app, prefix, orders) => app.mount(prefix, orders.fetch),
    ["/orders", "/orders"]
  ]
]) {
  test(`hono - ${title}`, async (t) => {
    const store = new SqliteIdempotencyStore({ path: ":memory:" });
    t.teardown(() => store.close());
    let runs = 0;
    const orders = new Hono();
    orders.post("/orders", idempotency({ store }), (c) => {
      runs++;
      return c.text(c.req.path);
    });
    const app = new Hono();
    install(app, "/v1", orders);
    install(app, "/v2", orders);

    const paths = [];
    for (const prefix of ["/v1", "/v2"]) {
      const res = await app.request(`${prefix}/orders`, {
        method: "POST",
        headers: { "Idempotency-Key": RACE_KEY },
        body: "{}"
      });
      paths.push(await res.text());
    }

    t.strictSame(paths, expected);
    t.equal(runs, new Set(expected).size);
  });
}

runAdapterTests({
  name: "hono",
  getHeader: (c, name) => c.req.header(name),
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
            send: (payload) => {
              if (typeof payload === "string") {
                return c.body(payload);
              }
              return c.json(payload);
            }
          };

          return handler(req, res);
        });
      },
      request: async (options) => {
        const headers = new Headers(options.headers);
        const host = headers.get("host") ?? "localhost";
        const url = new URL(options.path, `http://${host}`);

        const res = await app.request(url.toString(), {
          method: options.method,
          headers,
          body:
            options.body && typeof options.body === "object"
              ? JSON.stringify(options.body)
              : options.body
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
  createMiddleware: idempotency,
  createStore: () => new SqliteIdempotencyStore({ path: ":memory:" })
});
