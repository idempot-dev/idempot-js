import { once } from "node:events";
import http from "node:http";
import { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "tap";
import { trackCompletion } from "./replay-test-stores.js";

const KEY = "disconnect-key-123456789";

/**
 * What a handler does after the client disconnected. `raw` is the Node
 * `ServerResponse`, and `send` uses the native API of the framework.
 */
const DISCONNECT_CASES = {
  "sends a response": {
    respond: ({ send }) => send(201, "created"),
    body: "created"
  },
  "writes to the Node response": {
    respond: ({ raw }) => {
      raw.statusCode = 201;
      raw.setHeader("x-test", "sent");
      raw.end("created");
    },
    body: "created"
  },
  "gives the headers only to writeHead": {
    respond: ({ raw }) => {
      raw.writeHead(201, { "x-test": "sent" });
      raw.end("created");
    },
    body: "created"
  },
  "writes chunks": {
    respond: ({ raw }) => {
      raw.statusCode = 201;
      raw.setHeader("x-test", "sent");
      raw.write("crea");
      raw.write("ted");
      raw.end();
    },
    body: "created"
  },
  // The middleware cannot tell this call of `end` from a normal one.
  "ends the response after a part of the body": {
    respond: ({ raw }) => {
      raw.statusCode = 201;
      raw.setHeader("x-test", "sent");
      raw.write("crea");
      raw.end();
    },
    body: "crea"
  }
};

/**
 * What a handler does after the client disconnected, if the result is possibly
 * not the response of the operation. The adapters do not save it.
 */
const UNSAVED_CASES = {
  "sends a stream": ({ sendStream }) =>
    sendStream(201, Readable.from(["crea", "ted"])),
  "throws an error": () => {
    throw new Error("handler failed");
  },
  "ends the response before the content length": ({ raw }) => {
    raw.writeHead(201, { "content-length": 7 });
    raw.write("crea");
    raw.end();
  }
};

/**
 * Test what a retry gets if the client of the first request
 * disconnected. For the adapters that write to a Node `ServerResponse`.
 *
 * @param {Object} adapter
 * @param {string} adapter.name
 * @param {Function} adapter.createMiddleware - (options) => middleware
 * @param {Function} adapter.createStore
 * @param {Function} adapter.listen - (middleware, handler) => {port, close}.
 *   The app calls `handler({ raw, send, sendStream })` for `POST /test`, and
 *   handles its errors. The middleware runs before the app reads the body. `send` sets the header `x-test: sent`.
 */
export function runDisconnectTests({
  name,
  createMiddleware,
  createStore,
  listen
}) {
  /**
   * Send a request, disconnect its client, and send the request again.
   * @param {Object} t
   * @param {Function} handler
   * @param {(request: http.ClientRequest, claimed: Promise<void>) => Promise<any>} untilDisconnect -
   *   Resolves when the client must disconnect. `claimed` resolves when the
   *   store has the key.
   * @param {(completed: Promise<void>) => Promise<any>} untilRetry - Resolves
   *   when the client must send the request again
   * @param {string} [partialBody] - The start of a JSON body that the first
   *   request does not complete
   * @returns {Promise<{retry: Response, runs: number}>}
   */
  async function disconnectAndRetry(
    t,
    handler,
    untilDisconnect,
    untilRetry,
    partialBody
  ) {
    const sqlStore = createStore();
    const { store, completed } = trackCompletion(sqlStore);
    const claimed = Promise.withResolvers();
    const startProcessing = async (...args) => {
      const claim = await store.startProcessing(...args);
      claimed.resolve();
      return claim;
    };
    let runs = 0;
    const { port, close } = await listen(
      createMiddleware({ store: { ...store, startProcessing } }),
      (response) => {
        runs++;
        return handler(response);
      }
    );
    t.teardown(async () => {
      await close();
      await sqlStore.close();
    });

    const first = http.request({
      port,
      host: "127.0.0.1",
      path: "/test",
      method: "POST",
      headers: {
        "idempotency-key": KEY,
        ...(partialBody && {
          "content-type": "application/json",
          "content-length": partialBody.length + 1
        })
      }
    });
    first.on("error", () => {});
    if (partialBody) {
      first.write(partialBody);
    } else {
      first.end();
    }
    await untilDisconnect(first, claimed.promise);
    first.destroy();
    await untilRetry(completed);

    const retry = await fetch(`http://127.0.0.1:${port}/test`, {
      method: "POST",
      headers: { "idempotency-key": KEY }
    });
    return { retry, runs };
  }

  async function assertReplay(t, handler, untilDisconnect, body) {
    const { retry, runs } = await disconnectAndRetry(
      t,
      handler,
      untilDisconnect,
      (completed) => completed
    );
    t.equal(retry.status, 201);
    t.equal(retry.headers.get("x-idempotent-replayed"), "true");
    t.equal(retry.headers.get("x-test"), "sent");
    t.ok((await retry.text()) === body, "replays the body");
    t.equal(runs, 1);
  }

  /** Make a handler that responds after its client disconnected. */
  function afterDisconnect(respond) {
    const started = Promise.withResolvers();
    const responded = Promise.withResolvers();
    return {
      started: () => started.promise,
      responded: responded.promise,
      handler: async (response) => {
        const closed = once(response.raw, "close");
        started.resolve();
        await closed;
        try {
          return await respond(response);
        } finally {
          responded.resolve();
        }
      }
    };
  }

  for (const [scenario, { respond, body }] of Object.entries(
    DISCONNECT_CASES
  )) {
    test(`${name} - a client disconnects, then the handler ${scenario}`, async (t) => {
      const { started, handler } = afterDisconnect(respond);
      await assertReplay(t, handler, started, body);
    });
  }

  for (const [scenario, respond] of Object.entries(UNSAVED_CASES)) {
    test(`${name} - does not save the response if a client disconnects, then the handler ${scenario}`, async (t) => {
      const { started, responded, handler } = afterDisconnect(respond);
      const { retry, runs } = await disconnectAndRetry(
        t,
        handler,
        started,
        (completed) =>
          Promise.race([completed, responded.then(() => sleep(200))])
      );
      t.equal(retry.status, 409);
      t.equal(runs, 1);
    });
  }

  test(`${name} - does not save the error of a request that did not arrive in full`, async (t) => {
    const { retry, runs } = await disconnectAndRetry(
      t,
      () => {},
      async (request, claimed) => {
        await claimed;
        // Let the body parser start to read.
        await sleep(50);
      },
      (completed) => Promise.race([completed, sleep(200)]),
      '{"a":'
    );
    t.equal(retry.status, 409);
    t.equal(runs, 0);
  });

  test(`${name} - a client disconnects during a large response`, async (t) => {
    const body = "x".repeat(50_000_000);
    const untilFirstData = async (request) => {
      const [response] = await once(request, "response");
      response.on("error", () => {});
      await once(response, "data");
    };
    await assertReplay(t, ({ send }) => send(201, body), untilFirstData, body);
  });
}
