import { once } from "node:events";
import net from "node:net";
import { sleep } from "bun";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { idempotency } from "../../../packages/frameworks/hono/index.js";
import { BunSqlIdempotencyStore } from "../../../packages/stores/bun-sql/index.js";
import { createLostRaceStore } from "../../../tests/integration/shared/lost-race-store.js";
import { generateFingerprint } from "../../../packages/core/src/fingerprint.js";
import { runStoreTests } from "../../../packages/core/tests/store-adapter-suite.js";
import mysql from "mysql2/promise";
import { createRequire } from "node:module";
import { ulid } from "ulid";

const require = createRequire(import.meta.url);
const { Pool } = require("pg");

// The dev containers publish Postgres on 5433 and MySQL on 3307, while CI uses
// the defaults, so both ports come from the same variables the tap suites read.
const POSTGRES_PORT = process.env.POSTGRES_PORT ?? "5432";
const MYSQL_PORT = process.env.MYSQL_PORT ?? "3306";
const POSTGRES_URL = `postgres://idempot:idempot@localhost:${POSTGRES_PORT}/test`;
const MYSQL_URL = `mysql://idempot:idempot@localhost:${MYSQL_PORT}/test`;

function generateTestId() {
  return "t" + ulid().toLowerCase();
}

function generateIdempotencyKey() {
  return "key" + ulid().toLowerCase();
}

async function makeRequest(port, options) {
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
function recordCreates(store) {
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
 * @param {() => boolean | Promise<boolean>} condition
 * @param {number} [limit] - in milliseconds
 * @returns {Promise<void>}
 */
async function waitUntil(condition, limit = 4000) {
  const deadline = Date.now() + limit;
  while (!(await condition())) {
    if (Date.now() > deadline) {
      throw new Error("The condition stays false");
    }
    await sleep(10);
  }
}

/**
 * Start a proxy to a database server. It stops the traffic of a connection for
 * ever when the client sends a statement that contains `freezeOn`. If it is
 * `silent`, a new connection gets no reply.
 * @param {string} port
 * @returns {Promise<{port: number, silent: boolean, freezeOn: string | null, frozen: number, disconnect: () => void, close: () => void}>}
 */
async function startProxy(port) {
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
async function expectRecoveryFromStall(createStore, databasePort, freezeOn) {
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

function createApp(store) {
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
function testRowCounts(getStore) {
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

describe("BunSqlIdempotencyStore with PostgreSQL", () => {
  let server;
  let port;
  let store;
  let schema;

  beforeEach(async () => {
    schema = generateTestId();

    const pool = new Pool({
      host: "localhost",
      port: Number(POSTGRES_PORT),
      database: "test",
      user: "idempot",
      password: "idempot"
    });
    await pool.query(`CREATE SCHEMA IF NOT EXISTS ${schema}`);
    await pool.end();

    const connectionUrl = `${POSTGRES_URL}?search_path=${schema}`;
    store = new BunSqlIdempotencyStore(connectionUrl);
    const app = createApp(store);

    server = serve({
      fetch: app.fetch,
      port: 0
    });

    await new Promise((resolve) => server.on("listening", resolve));
    port = server.address().port;
  });

  afterEach(async () => {
    await store.close();

    const pool = new Pool({
      host: "localhost",
      port: Number(POSTGRES_PORT),
      database: "test",
      user: "idempot",
      password: "idempot"
    });
    await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await pool.end();

    server.close();
  });

  testRowCounts(() => store);

  runStoreTests({
    name: "bun-sql postgres",
    test,
    createStore: () =>
      new BunSqlIdempotencyStore(`${POSTGRES_URL}?search_path=${schema}`)
  });

  test("first request creates record", async () => {
    const key = generateIdempotencyKey();

    const response = await makeRequest(port, {
      idempotencyKey: key,
      body: { foo: "bar" }
    });

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ success: true, body: { foo: "bar" } });

    const pool = new Pool({
      host: "localhost",
      port: Number(POSTGRES_PORT),
      database: "test",
      user: "idempot",
      password: "idempot"
    });

    const records = await pool.query(
      `SELECT * FROM ${schema}.idempotency_records WHERE key = $1`,
      [key]
    );

    expect(records.rows.length).toBe(1);
    expect(records.rows[0].key).toBe(key);
    expect(records.rows[0].status).toBe("complete");

    await pool.end();
  });

  test("duplicate request returns cached response", async () => {
    const key = generateIdempotencyKey();

    const response1 = await makeRequest(port, {
      idempotencyKey: key,
      body: { foo: "bar" }
    });

    const response2 = await makeRequest(port, {
      idempotencyKey: key,
      body: { foo: "bar" }
    });

    expect(response1.status).toBe(200);
    expect(response2.status).toBe(200);
    expect(response2.headers["x-idempotent-replayed"]).toBe("true");
  });

  test("lost insert race returns 409 when winner is still processing", async () => {
    const key = generateIdempotencyKey();
    const fp = await generateFingerprint(JSON.stringify({ foo: "bar" }));

    // Seed the winner's processing record directly on the real bun-sql store
    // so the loser's insert hits the real driver's primary-key constraint.
    await store.startProcessing(key, fp, 60000);

    const wrapped = createLostRaceStore(store);
    const raceApp = createApp(wrapped);
    const raceServer = serve({ fetch: raceApp.fetch, port: 0 });
    await new Promise((resolve) => raceServer.on("listening", resolve));
    const racePort = raceServer.address().port;

    const response = await makeRequest(racePort, {
      idempotencyKey: key,
      body: { foo: "bar" }
    });
    raceServer.close();

    expect(response.status).toBe(409);
    expect(response.body.type).toMatch(/#section-2\.6$/);
    expect(response.body.retryable).toBe(true);
  });

  test("lost race with different payload returns 422", async () => {
    const key = generateIdempotencyKey();
    const winnerFp = await generateFingerprint(JSON.stringify({ foo: "bar" }));

    await store.startProcessing(key, winnerFp, 60000);

    const wrapped = createLostRaceStore(store);
    const raceApp = createApp(wrapped);
    const raceServer = serve({ fetch: raceApp.fetch, port: 0 });
    await new Promise((resolve) => raceServer.on("listening", resolve));
    const racePort = raceServer.address().port;

    const response = await makeRequest(racePort, {
      idempotencyKey: key,
      body: { foo: "different" }
    });
    raceServer.close();

    expect(response.status).toBe(422);
    expect(response.body.type).toMatch(/#section-2\.2$/);
    expect(response.body.retryable).toBe(false);
  });

  test("lost race replays 200 when winner already completed", async () => {
    const key = generateIdempotencyKey();
    const fp = await generateFingerprint(JSON.stringify({ foo: "bar" }));

    await store.startProcessing(key, fp, 60000);
    await store.complete(key, {
      status: 200,
      headers: { "content-type": "application/json" },
      body: '{"winner":true}'
    });

    const wrapped = createLostRaceStore(store);
    const raceApp = createApp(wrapped);
    const raceServer = serve({ fetch: raceApp.fetch, port: 0 });
    await new Promise((resolve) => raceServer.on("listening", resolve));
    const racePort = raceServer.address().port;

    const response = await makeRequest(racePort, {
      idempotencyKey: key,
      body: { foo: "bar" }
    });
    raceServer.close();

    expect(response.status).toBe(200);
    expect(response.body.winner).toBe(true);
    expect(response.headers["x-idempotent-replayed"]).toBe("true");
  });

  test("lost race re-lookup finds no record returns 409 (TTL expiry)", async () => {
    const key = generateIdempotencyKey();
    const fp = await generateFingerprint(JSON.stringify({ foo: "bar" }));

    await store.startProcessing(key, fp, 60000);

    // missRecheck: simulate the winner's record having expired (TTL) before
    // the loser's re-lookup runs -> KTD2 says the loser still gets a 409.
    const wrapped = createLostRaceStore(store, { missRecheck: true });
    const raceApp = createApp(wrapped);
    const raceServer = serve({ fetch: raceApp.fetch, port: 0 });
    await new Promise((resolve) => raceServer.on("listening", resolve));
    const racePort = raceServer.address().port;

    const response = await makeRequest(racePort, {
      idempotencyKey: key,
      body: { foo: "bar" }
    });
    raceServer.close();

    expect(response.status).toBe(409);
    expect(response.body.retryable).toBe(true);
  });

  test("lookup hides an expired record the purge could not reclaim", async () => {
    // More expired rows than the LIMIT 10 purge can reclaim, so an expired
    // record can survive the purge; the expiry guard must still hide it by
    // key and by fingerprint on the Postgres backend.
    for (let i = 0; i < 20; i++) {
      await store.startProcessing(
        `backlog-${i}`,
        `backlog-fp-${i}`,
        -100000 + i
      );
    }
    await store.startProcessing("target-key", "target-fp", -1);

    const byKey = await store.lookup("target-key", "other-fp");
    expect(byKey.byKey).toBeNull();

    const byFingerprint = await store.lookup("other-key", "target-fp");
    expect(byFingerprint.byFingerprint).toBeNull();
  });

  test("conflict with same fingerprint different key", async () => {
    const key1 = generateIdempotencyKey();
    const key2 = generateIdempotencyKey();

    const response1 = await makeRequest(port, {
      idempotencyKey: key1,
      body: { foo: "bar" }
    });
    // The middleware awaits store.complete() before responding, so the
    // conflict row is committed by the time response1 arrives. Asserting
    // response1 here keeps a transient first-request failure (which would
    // otherwise surface as a confusing "expected 409, got 200" below)
    // diagnosable.
    expect(response1.status).toBe(200);

    const response2 = await makeRequest(port, {
      idempotencyKey: key2,
      body: { foo: "bar" }
    });

    expect(response2.status).toBe(409);
  });

  describe("schema setup", () => {
    let admin;
    let log;

    beforeEach(async () => {
      log = spyOn(console, "error").mockImplementation(() => {});
      admin = new Pool({ connectionString: POSTGRES_URL, max: 1 });
      await admin.query(`SET search_path TO ${schema}`);
      // Create the table and the indexes.
      await store.lookup("key", "fp");
      await waitForIndexes();
    });

    afterEach(async () => {
      log.mockRestore();
      await admin.end();
    });

    async function waitForIndexes() {
      await waitUntil(async () => (await indexNames()).length === 2);
    }

    async function waitForLog() {
      await waitUntil(() => log.mock.calls.length > 0);
    }

    async function indexNames() {
      const { rows } = await admin.query(
        "SELECT indexname FROM pg_indexes WHERE schemaname = $1 AND indexname LIKE 'idx%' ORDER BY 1",
        [schema]
      );
      return rows.map(({ indexname }) => indexname);
    }

    /**
     * @param {() => Promise<void>} indexesDone - waits for the background task
     */
    async function firstLookup(indexesDone) {
      const instance = new BunSqlIdempotencyStore(
        `${POSTGRES_URL}?search_path=${schema}`
      );
      await instance.lookup("key", "fp");
      await indexesDone();
      await instance.close();
    }

    /**
     * Do the first lookups of a new instance while a write transaction is open.
     * @param {() => Promise<void>} [indexesDone] - waits for the background task
     * @returns {Promise<{creates: string[], outcome: string}>} outcome is
     *   "blocked" if the lookups, or a write of another instance, take longer
     *   than the default store timeout of the middlewares
     */
    async function lookupDuringWrite(indexesDone) {
      const instance = new BunSqlIdempotencyStore(
        `${POSTGRES_URL}?search_path=${schema}`
      );
      const creates = recordCreates(instance);
      await admin.query("BEGIN");
      await admin.query(
        "INSERT INTO idempotency_records (key, fingerprint, status, expires_at) VALUES ('open', 'open', 'processing', 0)"
      );
      const operations = Array.from({ length: 5 }, () =>
        instance.lookup("key", "fp")
      );
      await sleep(50);
      operations.push(store.startProcessing("other", "other", 60000));
      const done = Promise.all(operations).then(() => "done");
      const outcome = await Promise.race([
        done,
        sleep(450).then(() => "blocked")
      ]);
      await indexesDone?.();
      await admin.query("ROLLBACK");
      await done;
      await instance.close();
      return { creates, outcome };
    }

    test("creates a missing table", async () => {
      await admin.query("DROP TABLE idempotency_records");
      const instance = new BunSqlIdempotencyStore(
        `${POSTGRES_URL}?search_path=${schema}`
      );
      const creates = recordCreates(instance);

      await instance.lookup("key", "fp");
      await waitForIndexes();
      await instance.close();

      expect(creates).toEqual([
        expect.stringContaining("CREATE TABLE"),
        expect.stringContaining("CREATE INDEX idx_fingerprint"),
        expect.stringContaining("CREATE INDEX idx_expires_at")
      ]);
      expect(log).not.toHaveBeenCalled();
    });

    const INSERT_UNKNOWN_STATUS =
      "INSERT INTO idempotency_records (key, fingerprint, status, expires_at) VALUES ('other', 'other', 'unknown', 0)";

    test("a new table rejects an unknown status", async () => {
      const error = await admin
        .query(INSERT_UNKNOWN_STATUS)
        .catch((error) => error);
      expect(error.code).toBe("23514");
    });

    test("adds no status constraint to an existing table", async () => {
      await admin.query(
        "ALTER TABLE idempotency_records DROP CONSTRAINT idempotency_records_status_check"
      );
      const instance = new BunSqlIdempotencyStore(
        `${POSTGRES_URL}?search_path=${schema}`
      );

      try {
        await instance.startProcessing("key", "fp", 60000);
        await instance.complete("key", { status: 200, headers: {}, body: "" });
        const { byKey } = await instance.lookup("key", "fp");
        expect(byKey.status).toBe("complete");
      } finally {
        await instance.close();
      }
      const { rowCount } = await admin.query(INSERT_UNKNOWN_STATUS);
      expect(rowCount).toBe(1);
    });

    test.each(["JSON", "JSONB"])(
      "reads the headers from a %s column",
      async (type) => {
        await admin.query(
          `ALTER TABLE idempotency_records ALTER COLUMN response_headers TYPE ${type} USING NULL`
        );
        const instance = new BunSqlIdempotencyStore(
          `${POSTGRES_URL}?search_path=${schema}`
        );
        const response = {
          status: 200,
          headers: { "content-type": "text/plain" },
          body: "ok"
        };

        try {
          await instance.startProcessing("key", "fp", 60000);
          await instance.complete("key", response);
          const { byKey } = await instance.lookup("key", "fp");
          expect(byKey.response).toEqual(response);
        } finally {
          await instance.close();
        }
      }
    );

    test("recovers from a stalled setup", async () => {
      await expectRecoveryFromStall(
        (port) =>
          new BunSqlIdempotencyStore(
            `${POSTGRES_URL.replace(POSTGRES_PORT, port)}?search_path=${schema}`,
            { max: 1 }
          ),
        POSTGRES_PORT,
        "pg_indexes"
      );
    }, 15000);

    test("recovers from connection attempts without a reply", async () => {
      const proxy = await startProxy(POSTGRES_PORT);
      proxy.silent = true;
      const instance = new BunSqlIdempotencyStore(
        `${POSTGRES_URL.replace(POSTGRES_PORT, proxy.port)}?search_path=${schema}`,
        { max: 1 }
      );

      try {
        const start = Date.now();
        await expect(instance.lookup("key", "fp")).rejects.toThrow(/timeout/i);
        expect(Date.now() - start).toBeLessThan(5000);
        expect(log).toHaveBeenCalledTimes(1);

        proxy.silent = false;
        expect((await instance.lookup("key", "fp")).byKey).toBeNull();
      } finally {
        await instance.close();
        proxy.close();
      }
    }, 10000);

    test("waits while another connection creates the table", async () => {
      await admin.query("DROP TABLE idempotency_records");
      await admin.query("BEGIN");
      await admin.query(
        "CREATE TABLE idempotency_records (key TEXT PRIMARY KEY, fingerprint TEXT, status TEXT, response_status INT, response_headers TEXT, response_body TEXT, expires_at BIGINT)"
      );
      const instance = new BunSqlIdempotencyStore(
        `${POSTGRES_URL}?search_path=${schema}`
      );
      const creates = recordCreates(instance);

      const lookup = instance.lookup("key", "fp");
      lookup.catch(() => {});
      await waitUntil(() => creates.length > 2);
      await admin.query("COMMIT");

      expect((await lookup).byKey).toBeNull();
      await waitForIndexes();
      await instance.close();
      expect(log).not.toHaveBeenCalled();
    });

    test("a blocked setup leaves no statement on the server", async () => {
      const observer = new Pool({ connectionString: POSTGRES_URL, max: 1 });
      await admin.query("DROP TABLE idempotency_records");
      await admin.query("BEGIN");
      await admin.query("CREATE TABLE idempotency_records (key TEXT)");
      const instances = Array.from(
        { length: 3 },
        () =>
          new BunSqlIdempotencyStore(`${POSTGRES_URL}?search_path=${schema}`)
      );

      try {
        const results = await Promise.allSettled(
          instances.map((instance) => instance.lookup("key", "fp"))
        );
        for (const { reason } of results) {
          expect(reason.message).toContain("did not finish");
          expect(reason.cause.errno).toBe("55P03");
        }
        // The last statement can wait for 100 ms after its connection closes.
        await waitUntil(async () => {
          const { rows } = await observer.query(
            "SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%CREATE TABLE%idempotency_records%'"
          );
          return rows.length === 0;
        }, 2000);
      } finally {
        await admin.query("ROLLBACK");
        await Promise.all(instances.map((instance) => instance.close()));
        await observer.end();
      }
    }, 15000);

    test("a user with only data privileges can use an existing table", async () => {
      const role = generateTestId();
      await admin.query(`CREATE ROLE ${role} LOGIN PASSWORD 'idempot'`);
      await admin.query(`GRANT USAGE ON SCHEMA ${schema} TO ${role}`);
      await admin.query(
        `GRANT SELECT, INSERT, UPDATE, DELETE ON idempotency_records TO ${role}`
      );
      const limited = new BunSqlIdempotencyStore(
        `${POSTGRES_URL.replace("idempot:", `${role}:`)}?search_path=${schema}`
      );

      const creates = recordCreates(limited);
      try {
        await limited.startProcessing("limited", "limited", 60000);
        const { byKey } = await limited.lookup("limited", "limited");
        expect(byKey.status).toBe("processing");
        expect(creates).toEqual([]);
      } finally {
        await limited.close();
        await admin.query(`DROP OWNED BY ${role}`);
        await admin.query(`DROP ROLE ${role}`);
      }
    });

    test("an open write transaction does not block a new instance", async () => {
      expect(await lookupDuringWrite()).toEqual({
        creates: [],
        outcome: "done"
      });
    });

    test("an open write transaction does not block the instances when an index is missing", async () => {
      await admin.query("DROP INDEX idx_fingerprint");

      const { creates, outcome } = await lookupDuringWrite(waitForLog);
      expect(outcome).toBe("done");
      expect(log.mock.calls).toEqual([
        [
          expect.stringMatching(/missing: idx_fingerprint$/),
          expect.objectContaining({
            message: "canceling statement due to lock timeout",
            errno: "55P03"
          })
        ]
      ]);
      expect(creates).toEqual([
        expect.stringContaining("CREATE INDEX idx_fingerprint")
      ]);
      expect(await indexNames()).toEqual(["idx_expires_at"]);

      // The next instance creates the index.
      await firstLookup(waitForIndexes);
    });

    test("an open write transaction does not block the instances when both indexes are missing", async () => {
      await admin.query("DROP INDEX idx_fingerprint, idx_expires_at");

      expect((await lookupDuringWrite(waitForLog)).outcome).toBe("done");
    });

    test("a failed index does not prevent the other index", async () => {
      await admin.query("DROP INDEX idx_fingerprint, idx_expires_at");
      // Too long for an index entry.
      const fingerprint = Array.from({ length: 300 }, () => ulid()).join("");
      await store.startProcessing("long", fingerprint, 60000);

      await firstLookup(waitForLog);
      expect(await indexNames()).toEqual(["idx_expires_at"]);
    });

    test("continues after it loses the connection that creates an index", async () => {
      await admin.query("DROP INDEX idx_fingerprint");
      const proxy = await startProxy(POSTGRES_PORT);
      proxy.freezeOn = "CREATE INDEX";
      const instance = new BunSqlIdempotencyStore(
        `${POSTGRES_URL.replace(POSTGRES_PORT, proxy.port)}?search_path=${schema}`
      );

      try {
        await instance.lookup("key", "fp");
        await waitUntil(() => proxy.frozen === 1);
        // An unhandled rejection makes bun fail this test.
        proxy.disconnect();
        await waitForLog();

        expect(log.mock.calls).toEqual([
          [
            expect.stringMatching(/missing: idx_fingerprint$/),
            expect.any(Error)
          ]
        ]);
        await waitUntil(() =>
          instance.lookup("key", "fp").then(
            () => true,
            () => false
          )
        );
      } finally {
        await instance.close();
        proxy.close();
      }
    });

    test("instances that start together on an empty schema do not fail", async () => {
      await admin.query("DROP TABLE idempotency_records");
      const instances = Array.from(
        { length: 6 },
        () =>
          new BunSqlIdempotencyStore(`${POSTGRES_URL}?search_path=${schema}`)
      );

      const results = await Promise.allSettled(
        instances.map((instance) => instance.lookup("key", "fp"))
      );
      await waitForIndexes();
      await Promise.all(instances.map((instance) => instance.close()));

      expect(results.filter(({ status }) => status === "rejected")).toEqual([]);
    });

    test("does not use the table of a later schema when it cannot create its own", async () => {
      const first = generateTestId();
      const role = generateTestId();
      await admin.query(`CREATE SCHEMA ${first}`);
      await admin.query(`CREATE ROLE ${role} LOGIN PASSWORD 'idempot'`);
      await admin.query(`GRANT USAGE ON SCHEMA ${first}, ${schema} TO ${role}`);
      await admin.query(
        `GRANT SELECT, INSERT, UPDATE, DELETE ON idempotency_records TO ${role}`
      );
      const limited = new BunSqlIdempotencyStore(
        `${POSTGRES_URL.replace("idempot:", `${role}:`)}?search_path=${first},${schema}`
      );

      try {
        await expect(
          limited.startProcessing("first", "first", 60000)
        ).rejects.toThrow("permission denied for schema");
        expect(log.mock.calls).toHaveLength(1);
        const [message, error] = log.mock.calls[0];
        expect(message).toStartWith("Failed to set up the idempotency table");
        expect(error.code).toBe("ERR_POSTGRES_SERVER_ERROR");
        expect(error.errno).toBe("42501");
      } finally {
        await limited.close();
        await admin.query(`DROP SCHEMA ${first} CASCADE`);
        await admin.query(`DROP OWNED BY ${role}`);
        await admin.query(`DROP ROLE ${role}`);
      }
    });

    test("creates its table when a later schema in the search path has one", async () => {
      const first = generateTestId();
      await admin.query(`CREATE SCHEMA ${first}`);
      const instance = new BunSqlIdempotencyStore(
        `${POSTGRES_URL}?search_path=${first},${schema}`
      );

      try {
        await instance.startProcessing("first", "first", 60000);
        const { rows } = await admin.query(
          `SELECT key FROM ${first}.idempotency_records`
        );
        expect(rows).toEqual([{ key: "first" }]);
      } finally {
        await instance.close();
        await admin.query(`DROP SCHEMA ${first} CASCADE`);
      }
    });
  });
});

describe("BunSqlIdempotencyStore with MySQL", () => {
  let server;
  let port;
  let store;
  let mysqlConnection;

  beforeEach(async () => {
    mysqlConnection = await mysql.createConnection({
      host: "localhost",
      port: Number(MYSQL_PORT),
      user: "idempot",
      password: "idempot",
      allowPublicKeyRetrieval: true,
      database: "test"
    });
    // A stopped run can leave the table.
    await mysqlConnection.query("DROP TABLE IF EXISTS idempotency_records");

    // Bun >= 1.4 refuses the MySQL caching_sha2_password RSA public-key
    // handshake over insecure connections unless explicitly allowed.
    store = new BunSqlIdempotencyStore(MYSQL_URL, {
      allowPublicKeyRetrieval: true
    });
    const app = createApp(store);

    server = serve({
      fetch: app.fetch,
      port: 0
    });

    await new Promise((resolve) => server.on("listening", resolve));
    port = server.address().port;
  });

  afterEach(async () => {
    await store.close();
    await mysqlConnection.query("DROP TABLE IF EXISTS idempotency_records");
    await mysqlConnection.end();
    server.close();
  });

  testRowCounts(() => store);

  runStoreTests({
    name: "bun-sql mysql",
    test,
    createStore: () =>
      new BunSqlIdempotencyStore(MYSQL_URL, { allowPublicKeyRetrieval: true })
  });

  test("first request creates record", async () => {
    const key = generateIdempotencyKey();

    const response = await makeRequest(port, {
      idempotencyKey: key,
      body: { foo: "bar" }
    });

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ success: true, body: { foo: "bar" } });

    const [rows] = await mysqlConnection.query(
      "SELECT * FROM idempotency_records WHERE `key` = ?",
      [key]
    );

    expect(rows.length).toBe(1);
    expect(rows[0].key).toBe(key);
    expect(rows[0].status).toBe("complete");
  });

  test("duplicate request returns cached response", async () => {
    const key = generateIdempotencyKey();

    const response1 = await makeRequest(port, {
      idempotencyKey: key,
      body: { foo: "bar" }
    });

    const response2 = await makeRequest(port, {
      idempotencyKey: key,
      body: { foo: "bar" }
    });

    expect(response1.status).toBe(200);
    expect(response2.status).toBe(200);
    expect(response2.headers["x-idempotent-replayed"]).toBe("true");
  });

  test("lookup hides an expired record the purge could not reclaim", async () => {
    // More expired rows than the LIMIT 10 purge can reclaim, so an expired
    // record can survive the purge; the expiry guard must still hide it by
    // key and by fingerprint on the MySQL backend.
    for (let i = 0; i < 20; i++) {
      await store.startProcessing(
        `backlog-${i}`,
        `backlog-fp-${i}`,
        -100000 + i
      );
    }
    await store.startProcessing("target-key", "target-fp", -1);

    const byKey = await store.lookup("target-key", "other-fp");
    expect(byKey.byKey).toBeNull();

    const byFingerprint = await store.lookup("other-key", "target-fp");
    expect(byFingerprint.byFingerprint).toBeNull();
  });

  test("conflict with same fingerprint different key", async () => {
    const key1 = generateIdempotencyKey();
    const key2 = generateIdempotencyKey();

    const response1 = await makeRequest(port, {
      idempotencyKey: key1,
      body: { foo: "bar" }
    });
    // The middleware awaits store.complete() before responding, so the
    // conflict row is committed by the time response1 arrives. Asserting
    // response1 here keeps a transient first-request failure (which would
    // otherwise surface as a confusing "expected 409, got 200" below)
    // diagnosable.
    expect(response1.status).toBe(200);

    const response2 = await makeRequest(port, {
      idempotencyKey: key2,
      body: { foo: "bar" }
    });

    expect(response2.status).toBe(409);
  });

  test("recovers from a stalled setup", async () => {
    await expectRecoveryFromStall(
      (port) =>
        new BunSqlIdempotencyStore(MYSQL_URL.replace(MYSQL_PORT, port), {
          allowPublicKeyRetrieval: true,
          max: 1
        }),
      MYSQL_PORT,
      "SHOW INDEX"
    );
  }, 15000);

  describe("schema setup", () => {
    const rootOptions = {
      host: "localhost",
      port: Number(MYSQL_PORT),
      user: "root",
      password: "rootpass",
      allowPublicKeyRetrieval: true
    };
    let log;

    beforeEach(() => {
      log = spyOn(console, "error").mockImplementation(() => {});
    });

    afterEach(() => log.mockRestore());

    function createStore(options) {
      return new BunSqlIdempotencyStore(MYSQL_URL, {
        allowPublicKeyRetrieval: true,
        ...options
      });
    }

    async function indexNames() {
      const [rows] = await mysqlConnection.query(
        "SHOW INDEX FROM idempotency_records"
      );
      return rows.map(({ Key_name }) => Key_name).sort();
    }

    /**
     * Create the table on another connection, which takes some seconds and
     * blocks only this table.
     * @param {number} seconds
     * @returns {Promise<{stop: () => Promise<void>}>}
     */
    async function createTableSlowly(seconds) {
      // The user of mysqlConnection can stop only its own connections.
      const connection = await mysql.createConnection({
        ...rootOptions,
        user: "idempot",
        password: "idempot",
        database: "test"
      });
      const done = connection
        .query(
          `CREATE TABLE idempotency_records (
             \`key\` VARCHAR(255) PRIMARY KEY,
             fingerprint VARCHAR(255) NOT NULL,
             status VARCHAR(50) NOT NULL,
             response_status INT,
             response_headers TEXT,
             response_body TEXT,
             expires_at BIGINT NOT NULL,
             INDEX (fingerprint),
             INDEX (expires_at)
           ) SELECT 'other' AS \`key\`, 'other' AS fingerprint,
               'processing' AS status, SLEEP(${seconds}) AS response_status,
               ${Date.now() + 60000} AS expires_at`
        )
        .catch(() => {});
      await sleep(300);
      return {
        async stop() {
          await mysqlConnection.query(`KILL ${connection.threadId}`);
          await done;
          connection.destroy();
        }
      };
    }

    test("creates the missing table with its indexes", async () => {
      await store.lookup("key", "fp");
      const second = createStore();
      await second.lookup("key", "fp");
      await second.close();

      expect(await indexNames()).toEqual([
        "PRIMARY",
        "idx_expires_at",
        "idx_fingerprint"
      ]);
      expect(log).not.toHaveBeenCalled();
    });

    test("instances that start together do not fail", async () => {
      const instances = Array.from({ length: 12 }, () =>
        createStore({ max: 2 })
      );

      const results = await Promise.allSettled(
        instances.map((instance) => instance.lookup("key", "fp"))
      );
      await Promise.all(instances.map((instance) => instance.close()));

      expect(results.filter(({ status }) => status === "rejected")).toEqual([]);
      expect(log).not.toHaveBeenCalled();
    });

    test("waits while another connection creates the table", async () => {
      const other = await createTableSlowly(3);
      try {
        const { byKey } = await store.lookup("other", "fp");
        expect(byKey.key).toBe("other");
        expect(log).not.toHaveBeenCalled();
      } finally {
        await other.stop();
      }
    }, 10000);

    test("a blocked setup leaves no statement on the server", async () => {
      const other = await createTableSlowly(30);
      const instances = Array.from({ length: 3 }, () => createStore());
      try {
        const results = await Promise.allSettled(
          instances.map((instance) => instance.lookup("key", "fp"))
        );
        for (const { reason } of results) {
          expect(reason.message).toContain("did not finish");
          expect(reason.cause.errno).toBe(1205);
        }

        await sleep(2000);
        const [waiting] = await mysqlConnection.query(
          "SELECT info FROM information_schema.processlist WHERE state LIKE 'Waiting for%lock' AND info LIKE '%idempotency_records'"
        );
        expect(waiting).toEqual([]);
      } finally {
        await other.stop();
        await Promise.all(instances.map((instance) => instance.close()));
      }
    }, 15000);

    test("the setup does not change the lock limit of the pool", async () => {
      const instance = createStore({ max: 1 });
      await instance.lookup("key", "fp");
      const [row] = await instance.db.unsafe(
        "SELECT @@SESSION.lock_wait_timeout = @@GLOBAL.lock_wait_timeout AS same"
      );
      await instance.close();

      expect(Number(row.same)).toBe(1);
    });

    test("reports missing indexes and does not change the table", async () => {
      await store.lookup("key", "fp");
      // The second column of an index does not help the queries of the store.
      await mysqlConnection.query(
        `ALTER TABLE idempotency_records
           DROP INDEX idx_fingerprint,
           DROP INDEX idx_expires_at,
           ADD INDEX idx_status (status, expires_at),
           MODIFY response_body TEXT`
      );
      const definition = async () => {
        const [[row]] = await mysqlConnection.query(
          "SHOW CREATE TABLE idempotency_records"
        );
        return row["Create Table"];
      };
      const before = await definition();

      const instance = createStore();
      await instance.lookup("key", "fp");
      await instance.close();

      expect(log.mock.calls).toEqual([
        [expect.stringMatching(/no index on: fingerprint, expires_at$/)]
      ]);
      expect(await definition()).toBe(before);
    });

    test("accepts indexes with other names", async () => {
      await store.lookup("key", "fp");
      await mysqlConnection.query(
        "ALTER TABLE idempotency_records RENAME INDEX idx_fingerprint TO other_name"
      );

      const instance = createStore();
      await instance.lookup("key", "fp");
      await instance.close();

      expect(await indexNames()).toEqual([
        "PRIMARY",
        "idx_expires_at",
        "other_name"
      ]);
      expect(log).not.toHaveBeenCalled();
    });

    test("saves all Unicode text in a latin1 database", async () => {
      const admin = await mysql.createConnection(rootOptions);
      const database = generateTestId();
      await admin.query(`CREATE DATABASE ${database} CHARACTER SET latin1`);
      const instance = new BunSqlIdempotencyStore(
        `mysql://root:rootpass@localhost:${MYSQL_PORT}/${database}`,
        { allowPublicKeyRetrieval: true }
      );
      const text = "😀 日本";
      const response = { status: 200, headers: { "x-name": text }, body: text };

      try {
        await instance.startProcessing("key", "fp", 60000);
        await instance.complete("key", response);
        const { byKey } = await instance.lookup("key", "fp");
        expect(byKey.response).toEqual(response);
      } finally {
        await instance.close();
        await admin.query(`DROP DATABASE ${database}`);
        await admin.end();
      }
    });
  });

  test("saves a response larger than 64 KB", async () => {
    const body = "x".repeat(70000);
    await store.startProcessing("key", "fp", 60000);
    await store.complete("key", { status: 200, headers: {}, body });

    const { byKey } = await store.lookup("key", "fp");
    expect(byKey.response.body).toBe(body);
  });

  test("keys that differ only in case are different keys", async () => {
    await store.startProcessing("CaseKey-1", "fp-1", 60000);

    expect((await store.lookup("casekey-1", "fp-2")).byKey).toBeNull();
    await store.startProcessing("casekey-1", "fp-2", 60000);

    const { byKey } = await store.lookup("CaseKey-1", "x");
    expect(byKey.fingerprint).toBe("fp-1");
  });

  test("reads the headers from a JSON column", async () => {
    await store.lookup("key", "fp");
    await mysqlConnection.query(
      "ALTER TABLE idempotency_records MODIFY response_headers JSON"
    );
    await store.startProcessing("key", "fp", 60000);
    await store.complete("key", {
      status: 200,
      headers: { "content-type": "text/plain" },
      body: "ok"
    });

    const { byKey } = await store.lookup("key", "fp");
    expect(byKey.response.headers).toEqual({ "content-type": "text/plain" });
  });

  test("a user with only data privileges can use an existing table", async () => {
    // Create the table and the indexes.
    await store.lookup("key", "fp");
    const user = generateTestId();
    const admin = await mysql.createConnection({
      host: "localhost",
      port: Number(MYSQL_PORT),
      user: "root",
      password: "rootpass",
      allowPublicKeyRetrieval: true,
      database: "test"
    });
    await admin.query(`CREATE USER ${user} IDENTIFIED BY 'idempot'`);
    await admin.query(
      `GRANT SELECT, INSERT, UPDATE, DELETE ON idempotency_records TO ${user}`
    );
    const limited = new BunSqlIdempotencyStore(
      MYSQL_URL.replace("idempot:", `${user}:`),
      { allowPublicKeyRetrieval: true }
    );

    const creates = recordCreates(limited);
    try {
      await limited.startProcessing("limited", "limited", 60000);
      const { byKey } = await limited.lookup("limited", "limited");
      expect(byKey.status).toBe("processing");
      expect(creates).toEqual([]);

      await admin.query("DROP TABLE idempotency_records");
      const log = spyOn(console, "error").mockImplementation(() => {});
      const denied = new BunSqlIdempotencyStore(
        MYSQL_URL.replace("idempot:", `${user}:`),
        { allowPublicKeyRetrieval: true }
      );
      const lookup = denied.lookup("key", "fp");
      await expect(lookup).rejects.toThrow("CREATE command denied");
      expect(log).toHaveBeenCalledTimes(1);
      log.mockRestore();
      await denied.close();
    } finally {
      await limited.close();
      await admin.query(`DROP USER ${user}`);
      await admin.end();
    }
  });
});

describe("BunSqlIdempotencyStore with the name of another database type", () => {
  /**
   * @param {BunSqlIdempotencyStore} store
   */
  async function expectSavedResponse(store) {
    const response = { status: 201, headers: { "x-id": "1" }, body: "saved" };
    await store.startProcessing("key", "fp", 60000);
    await store.complete("key", response);
    const { byKey } = await store.lookup("key", "fp");
    expect(byKey.response).toEqual(response);
  }

  test("uses a MySQL database with postgres in its name", async () => {
    const database = `postgres_${generateTestId()}`;
    const admin = await mysql.createConnection({
      host: "localhost",
      port: Number(MYSQL_PORT),
      user: "root",
      password: "rootpass",
      allowPublicKeyRetrieval: true
    });
    await admin.query(`CREATE DATABASE ${database}`);
    const store = new BunSqlIdempotencyStore(
      `mysql://root:rootpass@localhost:${MYSQL_PORT}/${database}`,
      { allowPublicKeyRetrieval: true }
    );

    try {
      await expectSavedResponse(store);
    } finally {
      await store.close();
      await admin.query(`DROP DATABASE ${database}`);
      await admin.end();
    }
  });

  test("uses a PostgreSQL database with mysql in its name", async () => {
    const database = `mysql_${generateTestId()}`;
    const admin = new Pool({ connectionString: POSTGRES_URL });
    await admin.query(`CREATE DATABASE ${database}`);
    const store = new BunSqlIdempotencyStore(
      POSTGRES_URL.replace(/test$/, database)
    );

    try {
      await expectSavedResponse(store);
    } finally {
      await store.close();
      // close() does not wait for the connections that create the indexes.
      await admin.query(`DROP DATABASE ${database} WITH (FORCE)`);
      await admin.end();
    }
  });
});
