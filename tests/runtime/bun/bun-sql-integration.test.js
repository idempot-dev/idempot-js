import { sleep } from "bun";
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { idempotency } from "../../../packages/frameworks/hono/index.js";
import { BunSqlIdempotencyStore } from "../../../packages/stores/bun-sql/index.js";
import { createLostRaceStore } from "../../../tests/integration/shared/lost-race-store.js";
import { generateFingerprint } from "../../../packages/core/src/fingerprint.js";
import mysql from "mysql2/promise";
import { createRequire } from "module";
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

function createApp(store) {
  const app = new Hono();
  app.use("*", idempotency({ store }));
  app.post("/api", async (c) => {
    const body = await c.req.json();
    return c.json({ success: true, body });
  });
  return app;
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

    beforeEach(async () => {
      // Create the table and the indexes.
      await store.lookup("key", "fp");
      admin = new Pool({ connectionString: POSTGRES_URL, max: 1 });
      await admin.query(`SET search_path TO ${schema}`);
    });

    afterEach(() => admin.end());

    /**
     * Do the first lookup of a new instance while a write transaction is open.
     * @returns {Promise<string>} "done", or "blocked" after 3 seconds
     */
    async function lookupDuringWrite() {
      const instance = new BunSqlIdempotencyStore(
        `${POSTGRES_URL}?search_path=${schema}`
      );
      await admin.query("BEGIN");
      await admin.query(
        "INSERT INTO idempotency_records (key, fingerprint, status, expires_at) VALUES ('open', 'open', 'processing', 0)"
      );
      const lookup = instance.lookup("key", "fp").then(() => "done");
      const outcome = await Promise.race([
        lookup,
        sleep(3000).then(() => "blocked")
      ]);
      await admin.query("ROLLBACK");
      await lookup;
      await instance.close();
      return outcome;
    }

    test("a user with only data privileges cannot use an existing table", async () => {
      const role = generateTestId();
      await admin.query(`CREATE ROLE ${role} LOGIN PASSWORD 'idempot'`);
      await admin.query(`GRANT USAGE ON SCHEMA ${schema} TO ${role}`);
      await admin.query(
        `GRANT SELECT, INSERT, UPDATE, DELETE ON idempotency_records TO ${role}`
      );
      const limited = new BunSqlIdempotencyStore(
        `${POSTGRES_URL.replace("idempot:", `${role}:`)}?search_path=${schema}`
      );

      try {
        await expect(
          limited.startProcessing("limited", "limited", 60000)
        ).rejects.toThrow("permission denied for schema");
      } finally {
        await limited.close();
        await admin.query(`DROP OWNED BY ${role}`);
        await admin.query(`DROP ROLE ${role}`);
      }
    });

    test("an open write transaction blocks a new instance", async () => {
      expect(await lookupDuringWrite()).toBe("blocked");
    });

    test("an open write transaction blocks a new instance when an index is missing", async () => {
      await admin.query("DROP INDEX idx_fingerprint");

      expect(await lookupDuringWrite()).toBe("blocked");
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

  test("a user with only data privileges cannot use an existing table", async () => {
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

    try {
      await expect(
        limited.startProcessing("limited", "limited", 60000)
      ).rejects.toThrow("CREATE command denied");
    } finally {
      await limited.close();
      await admin.query(`DROP USER ${user}`);
      await admin.end();
    }
  });
});
