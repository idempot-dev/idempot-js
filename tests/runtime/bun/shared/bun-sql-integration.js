import { once } from "node:events";
import net from "node:net";
import { sleep } from "bun";
import { expect, spyOn, test } from "bun:test";
import { Hono } from "hono";
import { ulid } from "ulid";
import { idempotency } from "../../../../packages/frameworks/hono/index.js";

/** @import { BunSqlIdempotencyStore } from "../../../../packages/stores/bun-sql/index.js" */

export function generateTestId() {
  return "t" + ulid().toLowerCase();
}

export function generateIdempotencyKey() {
  return "key" + ulid().toLowerCase();
}

export async function makeRequest(port, options) {
  const { idempotencyKey, body } = options;
  const headers = {
    "content-type": "application/json"
  };
  if (idempotencyKey) {
    headers["idempotency-key"] = idempotencyKey;
  }

  const response = await fetch(`http://localhost:${port}/api`, {
    method: "POST",
    headers,
    body: JSON.stringify(body)
  });

  const responseBody = await response.json();
  const headersObj = {};
  response.headers.forEach((value, key) => {
    headersObj[key] = value;
  });

  return {
    status: response.status,
    headers: headersObj,
    body: responseBody
  };
}

/**
 * @param {BunSqlIdempotencyStore} store
 * @returns {string[]} the CREATE statements that the store runs from now on
 */
export function recordCreates(store) {
  const creates = [];
  const { db } = store;
  const record = (sql) => {
    if (sql.includes("CREATE")) {
      creates.push(sql);
    }
  };
  store.db = Object.assign(
    (strings, ...values) => {
      record(strings.join("?"));
      return db(strings, ...values);
    },
    {
      unsafe(sql, ...args) {
        record(sql);
        return db.unsafe(sql, ...args);
      },
      close: () => db.close()
    }
  );
  const open = store.openSetupConnection.bind(store);
  store.openSetupConnection = () => {
    const setup = open();
    return {
      async reserve() {
        const connection = await setup.reserve();
        return {
          unsafe(sql, ...args) {
            record(sql);
            return connection.unsafe(sql, ...args);
          },
          close: (options) => connection.close(options)
        };
      },
      close: () => setup.close()
    };
  };
  return creates;
}

/**
 * Start a proxy to a database server. It stops the traffic of a connection for
 * ever when the client sends a statement that contains `freezeOn`. If it is
 * `silent`, a new connection gets no reply.
 * @param {string} port
 * @returns {Promise<{port: number, silent: boolean, freezeOn: string | null, frozen: number, disconnect: () => void, close: () => void}>}
 */
export async function startProxy(port) {
  const sockets = [];
  const server = net.createServer((client) => {
    let frozen = proxy.silent;
    const upstream = net.connect(Number(port), "localhost");
    sockets.push(client, upstream);
    client.on("error", () => {});
    upstream.on("error", () => {});
    client.on("data", (data) => {
      if (proxy.freezeOn && data.includes(proxy.freezeOn)) {
        frozen = true;
        proxy.frozen++;
      }
      if (!frozen) {
        upstream.write(data);
      }
    });
    upstream.on("data", (data) => {
      if (!frozen) {
        client.write(data);
      }
    });
  });
  const proxy = {
    silent: false,
    freezeOn: null,
    frozen: 0,
    disconnect() {
      for (const socket of sockets) {
        socket.destroy();
      }
    },
    close() {
      proxy.disconnect();
      server.close();
    }
  };
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  proxy.port = server.address().port;
  return proxy;
}

/**
 * Test a store with one connection behind a proxy that stalls its setup.
 * @param {(port: number) => BunSqlIdempotencyStore} createStore
 * @param {string} databasePort
 * @param {string} freezeOn - a part of a statement of the setup
 */
export async function expectRecoveryFromStall(
  createStore,
  databasePort,
  freezeOn
) {
  const log = spyOn(console, "error").mockImplementation(() => {});
  const proxy = await startProxy(databasePort);
  proxy.freezeOn = freezeOn;
  try {
    const stalled = createStore(proxy.port);
    await expect(stalled.lookup("key", "fp")).rejects.toThrow("did not finish");
    expect(log).toHaveBeenCalledTimes(1);
    proxy.freezeOn = null;
    expect((await stalled.lookup("key", "fp")).byKey).toBeNull();
    await stalled.close();

    proxy.freezeOn = freezeOn;
    const closed = createStore(proxy.port);
    const lookup = closed.lookup("key", "fp");
    lookup.catch(() => {});
    while (proxy.frozen < 2) {
      await sleep(10);
    }
    const outcome = await Promise.race([
      closed.close().then(() => "closed"),
      sleep(1000).then(() => "pending")
    ]);
    expect(outcome).toBe("closed");
    await expect(lookup).rejects.toThrow("store is closed");
    expect(log).toHaveBeenCalledTimes(1);
  } finally {
    proxy.close();
    log.mockRestore();
  }
}

export function createApp(store) {
  const app = new Hono();
  app.use("*", idempotency({ store }));
  app.post("/api", async (c) => {
    const body = await c.req.json();
    return c.json({ success: true, body });
  });
  return app;
}

/**
 * Test the operations that depend on the number of rows that a statement wrote.
 * @param {() => BunSqlIdempotencyStore} getStore
 */
export function testRowCounts(getStore) {
  const response = { status: 200, headers: {}, body: "ok" };

  test("claim of an expired row", async () => {
    const store = getStore();
    await store.startProcessing("key", "old", -1000);

    await store.startProcessing("key", "new", 60000);
    expect((await store.lookup("key", "new")).byKey.fingerprint).toBe("new");
    await expect(store.startProcessing("key", "new", 60000)).rejects.toThrow(
      "Idempotency key already exists: key"
    );
  });

  test("complete without a record", async () => {
    await expect(getStore().complete("key", response)).rejects.toThrow(
      "No record found for key: key"
    );
  });

  test("complete two times with the same response", async () => {
    const store = getStore();
    await store.startProcessing("key", "fp", 60000);
    await store.complete("key", response);

    await expect(store.complete("key", response)).resolves.toBeUndefined();
  });
}

/**
 * @param {BunSqlIdempotencyStore} store
 */
export async function expectSavedResponse(store) {
  const response = { status: 201, headers: { "x-id": "1" }, body: "saved" };
  await store.startProcessing("key", "fp", 60000);
  await store.complete("key", response);
  const { byKey } = await store.lookup("key", "fp");
  expect(byKey.response).toEqual(response);
}
