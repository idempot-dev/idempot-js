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
    for (const cookie of TEST_COOKIES) {
      headers.append("SeT-CoOkIe", cookie);
    }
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
    headers: {
      "content-type": "text/plain",
      "x-idempotent-body-encoding": "utf8",
      "x-test": "sent"
    },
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

function requestWithBody({ method = "POST", key, body = "{}" }) {
  return new Request("http://localhost/test", {
    method,
    headers: key === undefined ? {} : { "Idempotency-Key": key },
    body,
    duplex: "half"
  });
}

for (const [name, request, expected] of [
  ["reads the body for a valid key", { key: RACE_KEY }, true],
  ["does not read the body for an invalid key", { key: "short" }, false],
  ["does not read the body without an optional key", {}, false],
  [
    "does not read the body for a method that is not protected",
    { method: "PUT", key: RACE_KEY },
    false
  ]
]) {
  test(`bun - ${name}`, async (t) => {
    const { store } = createRecordingStore();
    const handler = idempotency({ store, required: false })(
      () => new Response()
    );

    let isRead = false;
    const body = new ReadableStream(
      {
        pull: (controller) => {
          isRead = true;
          controller.close();
        }
      },
      { highWaterMark: 0 }
    );
    await handler(requestWithBody({ ...request, body }));
    t.equal(isRead, expected);
  });
}

for (const [name, body] of [
  ["a text body", " plain text\n"],
  ["an empty body", ""],
  ["a falsy JSON body", "false"]
]) {
  test(`bun - makes the fingerprint for ${name}`, async (t) => {
    const { store, calls } = createRecordingStore();
    const handler = idempotency({ store })(() => new Response());

    await handler(requestWithBody({ key: RACE_KEY, body }));
    t.strictSame(calls[0], [
      "lookup",
      RACE_KEY,
      await generateFingerprint(body)
    ]);
  });
}

test("bun - different binary bodies have different fingerprints", async (t) => {
  const { store, calls } = createRecordingStore();
  const handler = idempotency({ store })(() => new Response());

  for (const hex of ["08c801", "08c901"]) {
    const body = Buffer.from(hex, "hex");
    await handler(requestWithBody({ key: RACE_KEY, body }));
  }
  const [first, second] = calls
    .filter(([method]) => method === "lookup")
    .map(([, , fingerprint]) => fingerprint);
  t.type(first, "string");
  t.not(first, second);
});

test("bun - does not save an error from the handler", async (t) => {
  const { store, calls } = createRecordingStore();
  const handlerError = new Error("handler failed");
  const handler = idempotency({ store })(() => {
    throw handlerError;
  });

  const error = await handler(requestWithBody({ key: RACE_KEY })).catch(
    (reason) => reason
  );

  t.equal(error, handlerError);
  t.strictSame(
    calls.map(([method]) => method),
    ["lookup", "startProcessing"]
  );
});

test("bun - the handler gets the URL, the method and the headers", async (t) => {
  const { store } = createRecordingStore();
  const requests = [];
  const handler = idempotency({ store })((req) => {
    requests.push(req);
    return new Response();
  });

  const url = "http://localhost/test?page=2";
  await handler(
    new Request(url, {
      method: "PATCH",
      headers: { "Idempotency-Key": RACE_KEY, Authorization: "Bearer token" },
      body: "{}"
    })
  );

  t.equal(requests.length, 1);
  const [{ url: receivedUrl, method, headers }] = requests;
  t.equal(receivedUrl, url);
  t.equal(method, "PATCH");
  t.equal(headers.get("authorization"), "Bearer token");
  t.equal(headers.get("idempotency-key"), RACE_KEY);
});

test("bun - an error from the body stream reaches the caller", async (t) => {
  const { store, calls } = createRecordingStore();
  const bodyError = new Error("body failed");
  const handler = idempotency({ store })(() => new Response());

  const body = new ReadableStream({
    pull: (controller) => controller.error(bodyError)
  });
  const error = await handler(requestWithBody({ key: RACE_KEY, body })).catch(
    (reason) => reason
  );

  t.equal(error, bodyError);
  t.strictSame(calls, []);
});

test("bun - the response waits for the store", async (t) => {
  const { store, completeCalled, release } = createSlowCompleteStore();
  const handler = idempotency({ store })(
    () => new Response("created", { status: 201 })
  );

  let isSent = false;
  const response = handler(requestWithBody({ key: RACE_KEY }));
  const sent = response.then(() => {
    isSent = true;
  });
  await completeCalled;
  await new Promise((resolve) => setImmediate(resolve));
  t.equal(isSent, false);

  release();
  await sent;
  t.equal((await response).status, 201);
});

runAdapterTests({
  name: "bun",
  // The adapter does not complete the claim of a handler that throws.
  unsupportedReplays: ["an error from the handler"],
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
        );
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
