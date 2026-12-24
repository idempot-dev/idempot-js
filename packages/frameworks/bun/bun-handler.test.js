import { test } from "tap";
import { runAdapterTests } from "../../core/tests/framework-adapter-suite.js";
import { idempotency } from "./index.js";
import { SqliteIdempotencyStore } from "@idempot/sqlite-store";
import {
  createRaceStubStore,
  RACE_KEY
} from "../../core/tests/race-store-helper.js";
import {
  createCaptureTestStore,
  TEST_COOKIES,
  replayTestStores
} from "../../core/tests/replay-test-stores.js";

test("bun - returns markdown format when Accept: text/markdown", async (t) => {
  const store = new SqliteIdempotencyStore({ path: ":memory:" });
  const wrap = idempotency({ store, required: true });
  const handler = wrap(async () => Response.json({ ok: true }));

  const res = await handler(
    new Request("http://localhost/test", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "text/markdown"
      },
      body: JSON.stringify({})
    })
  );

  const body = await res.text();

  t.equal(res.status, 400, "should return 400");
  t.ok(
    res.headers.get("content-type").includes("text/markdown"),
    "should return markdown content type"
  );
  t.ok(body.includes("---"), "should have YAML frontmatter");

  await store.close();
});

test("bun - returns JSON format when Accept: application/json", async (t) => {
  const store = new SqliteIdempotencyStore({ path: ":memory:" });
  const wrap = idempotency({ store, required: true });
  const handler = wrap(async () => Response.json({ ok: true }));

  const res = await handler(
    new Request("http://localhost/test", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json"
      },
      body: JSON.stringify({})
    })
  );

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

async function raceRequest(store) {
  const wrap = idempotency({ store, required: true });
  const handler = wrap(async () => Response.json({ ok: true }));
  return handler(
    new Request("http://localhost/test", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": RACE_KEY
      },
      body: JSON.stringify({})
    })
  );
}

test("bun - lost race with winner still processing returns 409", async (t) => {
  const store = createRaceStubStore({
    secondLookup: { status: "processing" }
  });
  const res = await raceRequest(store);

  t.equal(res.status, 409, "loser should get 409 conflict");
  const body = await res.json();
  t.match(body.type, /#section-2\.6$/, "conflict references spec section 2.6");
});

test("bun - lost race with winner complete replays cached response 200", async (t) => {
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
  const res = await raceRequest(store);

  t.equal(res.status, 200, "loser should get 200 replay");
  t.equal(await res.text(), '{"winner":true}', "replays winner body");
});

for (const [scenario, store] of replayTestStores()) {
  test(`bun - keeps only non-cookie stored headers on ${scenario}`, async (t) => {
    const res = await raceRequest(store);
    t.equal(res.status, 202);
    t.equal(await res.text(), "saved response");
    t.equal(res.headers.get("x-test"), "cached");
    t.equal(res.headers.get("x-idempotent-replayed"), "true");
    t.same(res.headers.getSetCookie(), []);
  });
}

test("bun - keeps original cookies without storing them", async (t) => {
  const { store, completed } = createCaptureTestStore();
  const handler = idempotency({ store, required: true })(async () => {
    const headers = new Headers({
      "content-type": "text/plain",
      "x-test": "sent"
    });
    for (const cookie of TEST_COOKIES) headers.append("SeT-CoOkIe", cookie);
    return new Response("sent response", { status: 201, headers });
  });

  const res = await handler(
    new Request("http://localhost/test", {
      method: "POST",
      headers: { "idempotency-key": RACE_KEY },
      body: "{}"
    })
  );
  t.same(res.headers.getSetCookie(), TEST_COOKIES);
  t.same(await completed, {
    status: 201,
    headers: { "content-type": "text/plain", "x-test": "sent" },
    body: "sent response"
  });
});

test("bun - lost race re-lookup finds no record returns 409", async (t) => {
  const store = createRaceStubStore({ secondLookup: null });
  const res = await raceRequest(store);

  t.equal(res.status, 409, "no-record re-lookup returns 409 per KTD2");
});

test("bun - lost race re-lookup throws returns 503", async (t) => {
  const store = createRaceStubStore({
    secondLookup: null,
    relookupError: new Error("connection refused")
  });
  const res = await raceRequest(store);

  t.equal(res.status, 503, "re-lookup failure stays a 503");
});

test("bun - non-key-exists error from startProcessing stays 503", async (t) => {
  const store = createRaceStubStore({
    secondLookup: null,
    startError: new Error("connection refused")
  });
  const res = await raceRequest(store);

  t.equal(res.status, 503, "unrelated store error stays a 503");
});

runAdapterTests({
  name: "bun",
  // The adapter does not complete the claim of a handler that throws.
  unsupportedReplays: ["an error from the handler"],
  replayDefects: {
    "binary data": { body: /^\xef\xbf\xbdPNG.*\xef\xbf\xbd$/s },
    "text with a byte order mark": { body: /^id,name$/ },
    "a stream of binary data": { body: /^\xef\xbf\xbdPNG.*\xef\xbf\xbd$/s },
    "a stream without a content type": {
      contentType: "text/plain;charset=UTF-8"
    },
    "an empty body": { contentType: "text/plain;charset=UTF-8" },
    "status 204": { status: 500, body: /Invalid response status code 204$/ }
  },
  createReplayApp: (middleware, { status, headers, body, chunks }) => {
    const handler = middleware(
      () =>
        new Response(chunks ? ReadableStream.from(chunks) : body, {
          status,
          headers
        })
    );
    return {
      post: async (key) => {
        const res = await handler(
          new Request("http://localhost/test", {
            method: "POST",
            headers: { "Idempotency-Key": key }
          })
        ).catch((err) => new Response(err.message, { status: 500 }));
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
    /** @type {Map<string, (req: Request) => Promise<Response>>} */
    const routes = new Map();

    return {
      mount: (method, path, middleware, handler) => {
        const bunHandler = middleware(async (req) => {
          const contentType = req.headers.get("content-type") || "";
          let body;
          if (contentType.includes("application/json")) {
            try {
              body = await req.json();
            } catch {
              body = undefined;
            }
          } else {
            try {
              body = await req.text();
            } catch {
              body = undefined;
            }
          }

          const reqLike = { body };

          return new Promise((resolve) => {
            const res = {
              send: (data) => {
                if (typeof data === "string") {
                  resolve(new Response(data));
                } else {
                  resolve(Response.json(data));
                }
              }
            };
            Promise.resolve(handler(reqLike, res)).catch((err) => {
              resolve(
                new Response(JSON.stringify({ error: String(err) }), {
                  status: 500,
                  headers: { "Content-Type": "application/json" }
                })
              );
            });
          });
        });

        routes.set(`${method.toUpperCase()}:${path}`, bunHandler);
      },

      request: async (options) => {
        const routeHandler = routes.get(
          `${options.method.toUpperCase()}:${options.path}`
        );
        const url = new URL(options.path, "http://localhost");
        const headers = new Headers(options.headers || {});

        if (options.body && typeof options.body === "object") {
          headers.set("content-type", "application/json");
        }

        const req = new Request(url.toString(), {
          method: options.method,
          headers,
          body: options.body
            ? typeof options.body === "string"
              ? options.body
              : JSON.stringify(options.body)
            : undefined
        });

        const response = await routeHandler(req);

        const contentType = response.headers.get("content-type") || "";
        let body;
        if (contentType.includes("json")) {
          try {
            body = await response.json();
          } catch {
            body = await response.text();
          }
        } else {
          const text = await response.text();
          body = text || undefined;
        }

        return {
          status: response.status,
          headers: Object.fromEntries(response.headers.entries()),
          body
        };
      },

      teardown: async () => {
        routes.clear();
      }
    };
  },
  createMiddleware: (options) => idempotency(options),
  createStore: () => new SqliteIdempotencyStore({ path: ":memory:" })
});
