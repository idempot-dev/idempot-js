import { once } from "node:events";
import http from "node:http";
import { test } from "tap";
import { trackCompletion } from "./replay-test-stores.js";

const KEY = "disconnect-key-123456789";

/**
 * What a handler does after the client disconnected. `raw` is the Node
 * `ServerResponse`, and `send` uses the native API of the framework.
 */
const DISCONNECT_CASES = {
  "sends a response": {
    respond: ({ send }) => send(201, "created")
  },
  "writes to the Node response": {
    respond: ({ raw }) => {
      raw.statusCode = 201;
      raw.setHeader("x-test", "sent");
      raw.end("created");
    }
  },
  "gives the headers only to writeHead": {
    respond: ({ raw }) => {
      raw.writeHead(201, { "x-test": "sent" });
      raw.end("created");
    }
  },
  "writes chunks": {
    respond: ({ raw }) => {
      raw.statusCode = 201;
      raw.setHeader("x-test", "sent");
      raw.write("crea");
      raw.write("ted");
      raw.end();
    }
  },
  // The middleware cannot tell this call of `end` from a normal one.
  "ends the response after a part of the body": {
    respond: ({ raw }) => {
      raw.statusCode = 201;
      raw.setHeader("x-test", "sent");
      raw.write("crea");
      raw.end();
    }
  }
};

/**
 * Test what a retry gets if the client of the first request disconnected.
 * For the adapters that write to a Node `ServerResponse`.
 *
 * @param {Object} adapter
 * @param {string} adapter.name
 * @param {Function} adapter.createMiddleware - (options) => middleware
 * @param {Function} adapter.createStore
 * @param {Function} adapter.listen - (middleware, handler) => {port, close}.
 *   The app calls `handler({ raw, send })` for `POST /test`. `send` sets the
 *   header `x-test: sent`.
 */
export function runDisconnectTests({
  name,
  createMiddleware,
  createStore,
  listen
}) {
  for (const [scenario, { respond }] of Object.entries(DISCONNECT_CASES)) {
    test(`${name} - a client disconnects, then the handler ${scenario}`, async (t) => {
      const sqlStore = createStore();
      const { store, completed } = trackCompletion(sqlStore);
      const started = Promise.withResolvers();
      let runs = 0;
      const { port, close } = await listen(
        createMiddleware({ store }),
        async (response) => {
          runs++;
          const closed = once(response.raw, "close");
          started.resolve();
          await closed;
          respond(response);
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
        headers: { "idempotency-key": KEY }
      });
      first.on("error", () => {});
      first.end();
      await started.promise;
      first.destroy();
      await Promise.race([
        completed,
        new Promise((resolve) => setTimeout(resolve, 500))
      ]);

      const retry = await fetch(`http://127.0.0.1:${port}/test`, {
        method: "POST",
        headers: { "idempotency-key": KEY }
      });
      t.equal(retry.status, 409);
      t.equal(runs, 1);
    });
  }
}
