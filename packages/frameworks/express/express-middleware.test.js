import { test } from "tap";
import compression from "compression";
import express from "express";
import { once } from "node:events";
import http from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { runAdapterTests } from "../../core/tests/framework-adapter-suite.js";
import { runDisconnectTests } from "../../core/tests/disconnect-suite.js";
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
  trackCompletion,
  TEST_COOKIES,
  replayTestStores
} from "../../core/tests/replay-test-stores.js";

// Content negotiation tests
test("express - returns markdown format when Accept: text/markdown", async (t) => {
  const store = new SqliteIdempotencyStore({ path: ":memory:" });
  const app = express();
  app.use(express.json());

  const middleware = idempotency({ store, required: true });
  app.post("/test", middleware, (req, res) => res.json({ ok: true }));

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, resolve));
  const port = server.address().port;

  const response = await new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "localhost",
        port,
        path: "/test",
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "text/markdown"
        }
      },
      (res) => {
        let data = "";
        res.on("data", (chunk) => (data += chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: data
          });
        });
      }
    );
    req.on("error", reject);
    req.write(JSON.stringify({}));
    req.end();
  });

  t.equal(response.status, 400, "should return 400");
  t.ok(
    response.headers["content-type"].includes("text/markdown"),
    "should return markdown content type"
  );
  t.ok(response.body.includes("---"), "should have YAML frontmatter");

  server.close();
  await store.close();
});

test("express - returns JSON format when Accept: application/json", async (t) => {
  const store = new SqliteIdempotencyStore({ path: ":memory:" });
  const app = express();
  app.use(express.json());

  const middleware = idempotency({ store, required: true });
  app.post("/test", middleware, (req, res) => res.json({ ok: true }));

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, resolve));
  const port = server.address().port;

  const response = await new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "localhost",
        port,
        path: "/test",
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json"
        }
      },
      (res) => {
        let data = "";
        res.on("data", (chunk) => (data += chunk));
        res.on("end", () => {
          const contentType = res.headers["content-type"] || "";
          const isJson =
            contentType.includes("application/json") ||
            contentType.includes("application/problem+json");
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: isJson ? JSON.parse(data) : data
          });
        });
      }
    );
    req.on("error", reject);
    req.write(JSON.stringify({}));
    req.end();
  });

  t.equal(response.status, 400, "should return 400");
  t.ok(
    response.headers["content-type"].includes("application/json"),
    "should return JSON content type"
  );
  t.ok(response.body.type, "should have type field in JSON body");

  server.close();
  await store.close();
});

// --- Lost-race reroute: startProcessing throws IdempotencyKeyExistsError ---

async function raceRequest(store) {
  const app = express();
  app.use(express.json());
  app.post("/test", idempotency({ store, required: true }), (req, res) =>
    res.json({ ok: true })
  );

  return postTestRequest(app);
}

async function postTestRequest(app) {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, resolve));
  const port = server.address().port;

  const response = await new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "localhost",
        port,
        path: "/test",
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": RACE_KEY
        }
      },
      (res) => {
        let data = "";
        res.on("data", (chunk) => (data += chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: data
          });
        });
      }
    );
    req.on("error", reject);
    req.write(JSON.stringify({}));
    req.end();
  });

  server.close();
  return response;
}

test("express - lost race with winner still processing returns 409", async (t) => {
  const store = createRaceStubStore({
    secondLookup: { status: "processing" }
  });
  const response = await raceRequest(store);

  t.equal(response.status, 409, "loser should get 409 conflict");
  t.match(
    JSON.parse(response.body).type,
    /#section-2\.6$/,
    "conflict references spec section 2.6"
  );
});

test("express - lost race with winner complete replays cached response 200", async (t) => {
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
  const response = await raceRequest(store);

  t.equal(response.status, 200, "loser should get 200 replay");
  t.equal(response.body, '{"winner":true}', "replays winner body");
});

for (const [scenario, store] of replayTestStores()) {
  test(`express - keeps only the current cookies on ${scenario}`, async (t) => {
    const app = express();
    app.use(express.json(), (_req, res, next) => {
      res.set("Set-Cookie", ["current=1", "current=2"]);
      next();
    });
    app.post("/test", idempotency({ store, required: true }), (_req, res) =>
      res.status(500).end()
    );

    const response = await postTestRequest(app);
    t.equal(response.status, 202);
    t.equal(response.body, "saved response");
    t.equal(response.headers["x-test"], "cached");
    t.equal(response.headers["x-idempotent-replayed"], "true");
    t.same(response.headers["set-cookie"], ["current=1", "current=2"]);
  });
}

test("express - keeps original cookies without storing them", async (t) => {
  const { store, completed } = createCaptureTestStore();
  const app = express();
  app.disable("x-powered-by");
  app.disable("etag");
  app.use(express.json());
  app.post("/test", idempotency({ store, required: true }), (_req, res) => {
    res.set({ "SeT-CoOkIe": [...TEST_COOKIES], "X-Test": "sent" });
    res.status(201).type("text/plain").send("sent response");
  });

  const res = await postTestRequest(app);
  t.same(res.headers["set-cookie"], TEST_COOKIES);
  t.same(await completed, {
    status: 201,
    headers: {
      "content-length": 13,
      "content-type": "text/plain; charset=utf-8",
      "x-idempotent-body-encoding": "utf8",
      "x-test": "sent"
    },
    body: "sent response"
  });
});

test("express - lost race re-lookup finds no record returns 409", async (t) => {
  const store = createRaceStubStore({ secondLookup: null });
  const response = await raceRequest(store);

  t.equal(response.status, 409, "no-record re-lookup returns 409 per KTD2");
});

test("express - lost race re-lookup throws returns 503", async (t) => {
  const store = createRaceStubStore({
    secondLookup: null,
    relookupError: new Error("connection refused")
  });
  const response = await raceRequest(store);

  t.equal(response.status, 503, "re-lookup failure stays a 503");
});

test("express - non-key-exists error from startProcessing stays 503", async (t) => {
  const store = createRaceStubStore({
    secondLookup: null,
    startError: new Error("connection refused")
  });
  const response = await raceRequest(store);

  t.equal(response.status, 503, "unrelated store error stays a 503");
});

async function serve(app) {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, resolve));

  return {
    post: async (key, { headers, body } = {}) => {
      const res = await fetch(
        `http://localhost:${server.address().port}/test`,
        {
          method: "POST",
          headers: { ...headers, "Idempotency-Key": key },
          body
        }
      );
      return {
        status: res.status,
        headers: Object.fromEntries(res.headers),
        body: Buffer.from(await res.arrayBuffer())
      };
    },
    close: () => new Promise((resolve) => server.close(resolve))
  };
}

for (const [name, response, expected] of [
  [
    "a length that does not match the body",
    { status: 200, headers: { "content-length": 1000 }, body: "saved" },
    { status: 200, body: "saved" }
  ],
  [
    "no body",
    { status: 201, headers: {}, body: null },
    { status: 201, body: "" }
  ]
]) {
  test(`express - replays a record from an earlier version with ${name}`, async (t) => {
    const app = express();
    const store = createRaceStubStore({
      secondLookup: { status: "complete", response }
    });
    app.post("/test", idempotency({ store }), (_req, res) => res.end());
    const { post, close } = await serve(app);
    t.teardown(close);

    const { status, body } = await post(RACE_KEY);
    t.same({ status, body: body.toString() }, expected);
  });
}

test("express - a problem response uses the json spaces setting", async (t) => {
  const { store } = createRecordingStore();
  const app = express();
  app.set("json spaces", 2);
  app.post("/test", idempotency({ store }), (_req, res) => res.end());
  const { post, close } = await serve(app);
  t.teardown(close);

  const { status, body } = await post("short");
  t.equal(status, 400);
  const text = body.toString();
  t.equal(text, JSON.stringify(JSON.parse(text), null, 2));
});

for (const [name, install, contentType, body, fingerprintedText] of [
  [
    "a string body",
    (app, middleware) => app.use(express.text(), middleware),
    "text/plain",
    "plain text",
    "plain text"
  ],
  [
    "a falsy JSON body",
    (app, middleware) => app.use(express.json({ strict: false }), middleware),
    "application/json",
    "false",
    ""
  ],
  [
    "a body that no parser read yet",
    (app, middleware) => app.use(middleware, express.json()),
    "application/json",
    '{"foo":"bar"}',
    ""
  ]
]) {
  test(`express - makes the fingerprint for ${name}`, async (t) => {
    const { store, calls } = createRecordingStore();
    const app = express();
    install(app, idempotency({ store }));
    app.post("/test", (_req, res) => res.end());
    const { post, close } = await serve(app);
    t.teardown(close);

    const { status } = await post(RACE_KEY, {
      headers: { "content-type": contentType },
      body
    });
    t.equal(status, 200);
    t.strictSame(calls[0], [
      "lookup",
      RACE_KEY,
      await generateFingerprint(fingerprintedText)
    ]);
  });
}

test("express - stores a repeated header as an array", async (t) => {
  const { store, completed } = createCaptureTestStore();
  const app = express();
  app.post("/test", idempotency({ store }), (_req, res) =>
    res.set("X-Repeated", ["a", "b"]).end()
  );
  const { post, close } = await serve(app);
  t.teardown(close);

  await post(RACE_KEY);
  t.strictSame((await completed).headers["x-repeated"], ["a", "b"]);
});

const LONG_TEXT = "compress me ".repeat(200);

for (const [position, install] of Object.entries({
  before: (app, middleware) => app.use(compression(), middleware),
  after: (app, middleware) => app.use(middleware, compression())
})) {
  for (const [method, respond] of Object.entries({
    send: (res) => res.type("text/plain").send(LONG_TEXT),
    "writeHead and end": (res) =>
      res.writeHead(200, { "Content-Type": "text/plain" }).end(LONG_TEXT)
  })) {
    test(`express - replays ${method} with compression ${position} the adapter`, async (t) => {
      const { store, completed } = trackCompletion(
        new SqliteIdempotencyStore({ path: ":memory:" })
      );
      const app = express();
      install(app, idempotency({ store }));
      app.post("/test", (_req, res) => respond(res));
      const { post, close } = await serve(app);
      t.teardown(close);

      const first = await post(RACE_KEY);
      t.equal(first.headers["content-encoding"], "gzip");
      t.equal(first.body.toString(), LONG_TEXT);

      await completed;
      const replay = await post(RACE_KEY);
      t.equal(replay.headers["x-idempotent-replayed"], "true");
      t.equal(replay.headers["content-type"], first.headers["content-type"]);
      t.equal(replay.headers["content-encoding"], "gzip");
      t.equal(replay.body.toString(), LONG_TEXT);
    });
  }
}

for (const [name, method, isChunked] of [
  ["a method that is not protected", "PUT", false],
  ["a method that is not protected, in chunks", "PUT", true],
  ["a missing optional key", "POST", false]
]) {
  test(`express - a later body parser gets the body for ${name}`, async (t) => {
    const app = express();
    app.set("env", "test");
    // This listener lets the body flow as soon as a middleware waits.
    app.use((req, _res, next) => {
      req.on("data", () => {});
      next();
    });
    app.use(
      idempotency({ store: createRecordingStore().store, required: false })
    );
    app.use(express.json());
    app.all("/test", (req, res) => res.json(req.body));
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.teardown(() => server.close());

    const body = '{"a":1}';
    const req = http.request({
      port: server.address().port,
      path: "/test",
      method,
      agent: false,
      headers: {
        "content-type": "application/json",
        ...(isChunked ? {} : { "content-length": body.length })
      }
    });
    if (isChunked) {
      req.write(body);
      req.end();
    } else {
      req.end(body);
    }
    const [res] = await once(req, "response");

    t.equal(res.statusCode, 200);
    t.equal(Buffer.concat(await res.toArray()).toString(), body);
  });
}

test("express - replays a response if the application replaces Promise", async (t) => {
  t.intercept(globalThis, "Promise", {
    configurable: true,
    writable: true,
    value: class extends Promise {}
  });
  const store = new SqliteIdempotencyStore({ path: ":memory:" });
  let handlerRuns = 0;
  const app = express();
  app.post("/test", idempotency({ store }), (_req, res) => {
    handlerRuns++;
    res.status(201).send("created");
  });
  const server = await serve(app);
  t.teardown(server.close);

  const first = await server.post(RACE_KEY);
  const replay = await server.post(RACE_KEY);

  t.equal(first.status, 201);
  t.equal(replay.status, 201);
  t.equal(replay.headers["x-idempotent-replayed"], "true");
  t.equal(handlerRuns, 1);
});

// Run shared adapter test suite
runAdapterTests({
  name: "express",
  createReplayApp: (middleware, { status, headers, body, chunks, error }) => {
    const app = express();
    app.set("env", "test");
    app.post("/test", middleware, (_req, res) => {
      if (error) {
        throw new Error(error);
      }
      res.status(status);
      for (const [name, value] of Object.entries(headers)) {
        res.setHeader(name, value);
      }
      if (chunks) {
        Readable.from(chunks).pipe(res);
      } else if (body === null) {
        res.end();
      } else {
        res.send(body);
      }
    });
    return serve(app);
  },
  setup: async () => {
    const app = express();
    app.use(express.json());
    app.use(express.text({ type: "text/plain" }));

    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, resolve));
    const port = server.address().port;

    return {
      mount: (method, path, middleware, handler) => {
        app[method.toLowerCase()](path, middleware, handler);
      },
      request: async (options) => {
        return new Promise((resolve, reject) => {
          const reqOptions = {
            hostname: "localhost",
            port,
            path: options.path,
            method: options.method,
            headers: options.headers || {}
          };

          if (options.body && typeof options.body === "object") {
            reqOptions.headers["Content-Type"] = "application/json";
          }

          const req = http.request(reqOptions, (res) => {
            let data = "";
            res.on("data", (chunk) => (data += chunk));
            res.on("end", () => {
              const contentType = res.headers["content-type"] || "";
              let body;

              if (contentType.includes("json")) {
                try {
                  body = JSON.parse(data);
                } catch {
                  body = data;
                }
              } else {
                body = data;
              }

              resolve({
                status: res.statusCode,
                headers: res.headers,
                body
              });
            });
          });

          req.on("error", reject);

          if (options.body) {
            const body =
              typeof options.body === "string"
                ? options.body
                : JSON.stringify(options.body);
            req.write(body);
          }
          req.end();
        });
      },
      teardown: async () => {
        server.close();
      }
    };
  },
  createMiddleware: (options) => idempotency(options),
  createStore: () => new SqliteIdempotencyStore({ path: ":memory:" })
});

runDisconnectTests({
  name: "express",
  createMiddleware: (options) => idempotency(options),
  createStore: () => new SqliteIdempotencyStore({ path: ":memory:" }),
  listen: async (middleware, handler) => {
    const app = express();
    app.set("env", "test");
    app.post("/test", middleware, express.json(), (_req, res) =>
      handler({
        raw: res,
        send: (status, body) =>
          res.status(status).set("x-test", "sent").send(body),
        sendStream: (status, stream) => pipeline(stream, res.status(status))
      })
    );
    // Without a delay: the error can come before Node closes the response.
    app.use((error, _req, res, _next) => {
      res.status(error.status ?? 500).send(error.message);
    });
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    return {
      port: server.address().port,
      close: () => new Promise((resolve) => server.close(resolve))
    };
  }
});

for (const { order, middlewareFirst, contentType, statuses, warningCount } of [
  {
    order: "after the body parser",
    middlewareFirst: false,
    contentType: "application/json",
    statuses: [200, 422],
    warningCount: 0
  },
  {
    order: "before the body parser",
    middlewareFirst: true,
    contentType: "application/json",
    statuses: [200, 200],
    warningCount: 1
  },
  {
    order: "after a parser that does not accept the content type",
    middlewareFirst: false,
    contentType: "text/plain",
    statuses: [200, 200],
    warningCount: 1
  }
]) {
  test(`express - ${warningCount ? "warns" : "does not warn"} if it runs ${order}`, async (t) => {
    const warnings = t.capture(console, "warn");
    const { store, completed } = trackCompletion(
      new SqliteIdempotencyStore({ path: ":memory:" })
    );
    const app = express();
    const handlers = [express.json(), idempotency({ store })];
    app.use(middlewareFirst ? handlers.reverse() : handlers);
    app.post("/test", (_req, res) => res.json({ ok: true }));
    const server = app.listen(0);
    t.teardown(() => server.close());
    await once(server, "listening");

    const post = async (body) => {
      const response = await fetch(
        `http://localhost:${server.address().port}/test`,
        {
          method: "POST",
          headers: { "Content-Type": contentType, "Idempotency-Key": RACE_KEY },
          body
        }
      );
      await response.text();
      return response.status;
    };
    const first = await post('{"a":1}');
    await completed;
    t.same([first, await post('{"b":2}')], statuses);

    t.equal(warnings().length, warningCount);
    for (const { args } of warnings()) {
      t.match(args[0], "/frameworks/express#middleware-order");
      t.same(args[1], { contentType });
    }
  });
}
