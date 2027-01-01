import { createRequire } from "node:module";
import { sleep } from "bun";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { serve } from "@hono/node-server";
import { ulid } from "ulid";
import { runStoreTests } from "../../../packages/core/tests/store-adapter-suite.js";
import { BunSqlIdempotencyStore } from "../../../packages/stores/bun-sql/index.js";
import { identifyApiRequest } from "../../../tests/integration/shared/request.js";
import { createLostRaceStore } from "../../../tests/integration/shared/lost-race-store.js";
import {
  createApp,
  createTable,
  expectRecoveryFromStall,
  expectSavedResponse,
  generateIdempotencyKey,
  generateTestId,
  makeRequest,
  recordCreates,
  startProxy
} from "./shared/bun-sql-integration.js";

const require = createRequire(import.meta.url);
const { Pool } = require("pg");

// The dev containers publish Postgres on 5433, while CI uses the default, so the
// port comes from the same variable the tap suites read.
const POSTGRES_PORT = process.env.POSTGRES_PORT ?? "5432";
const POSTGRES_URL = `postgres://idempot:idempot@localhost:${POSTGRES_PORT}/test`;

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

  runStoreTests({
    name: "bun-sql postgres",
    test,
    createStore: () =>
      new BunSqlIdempotencyStore(`${POSTGRES_URL}?search_path=${schema}`)
  });

  test("first request creates record", async () => {
    await createTable(store);
    const key = generateIdempotencyKey();

    const { recordKey } = await identifyApiRequest({
      idempotencyKey: key,
      body: { foo: "bar" }
    });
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
      [recordKey]
    );

    expect(records.rows.length).toBe(1);
    expect(records.rows[0].key).toBe(recordKey);
    expect(records.rows[0].status).toBe("complete");

    await pool.end();
  });

  test("duplicate request returns cached response", async () => {
    await createTable(store);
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
    const { recordKey, fingerprint } = await identifyApiRequest({
      idempotencyKey: key,
      body: { foo: "bar" }
    });

    // Seed the winner's processing record directly on the real bun-sql store
    // so the loser's insert hits the real driver's primary-key constraint.
    await store.startProcessing(recordKey, fingerprint, 60000);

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
    const { recordKey, fingerprint } = await identifyApiRequest({
      idempotencyKey: key,
      body: { foo: "bar" }
    });

    await store.startProcessing(recordKey, fingerprint, 60000);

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
    const { recordKey, fingerprint } = await identifyApiRequest({
      idempotencyKey: key,
      body: { foo: "bar" }
    });

    await store.startProcessing(recordKey, fingerprint, 60000);
    await store.complete(recordKey, {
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
    const { recordKey, fingerprint } = await identifyApiRequest({
      idempotencyKey: key,
      body: { foo: "bar" }
    });

    await store.startProcessing(recordKey, fingerprint, 60000);

    // missRecheck: simulate the winner's record having expired (TTL) before
    // the loser's re-lookup runs. The loser still gets a 409.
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

  test("lookup purges the records that expired first", async () => {
    // The newest is first in the table, so a purge in table order removes it.
    for (let i = 0; i < 12; i++) {
      await store.startProcessing(`expired-${i}`, `fp-${i}`, -1000 * (i + 1));
    }

    await store.lookup("other-key", "other-fp");

    const rows = await store.db.unsafe(
      "SELECT key FROM idempotency_records ORDER BY key"
    );
    expect(rows.map(({ key }) => key)).toEqual(["expired-0", "expired-1"]);
  });

  test("a purge removes only 10 records", async () => {
    await store.startProcessing("live", "live", 60000);
    // With these statistics, PostgreSQL can run a subquery again for each record.
    await store.db.unsafe("ANALYZE idempotency_records");
    await store.db.unsafe(
      "INSERT INTO idempotency_records (key, fingerprint, status, expires_at) SELECT 'k' || i, 'f' || i, 'complete', i FROM generate_series(1, 30) i"
    );

    await store.lookup("other", "other");

    const rows = await store.db.unsafe("SELECT key FROM idempotency_records");
    expect(rows).toHaveLength(21);
  });

  test("a purge skips a record that a claim renews", async () => {
    await store.startProcessing("key", "old", -1);
    const pool = new Pool({ connectionString: POSTGRES_URL });
    const other = await pool.connect();
    let outcome;
    try {
      await other.query("BEGIN");
      await other.query(
        `UPDATE ${schema}.idempotency_records SET fingerprint = 'new', expires_at = $1 WHERE key = 'key'`,
        [Date.now() + 60000]
      );

      // Two purges that wait for the records of each other are a deadlock.
      const lookup = store.lookup("other", "other").then(() => "done");
      outcome = await Promise.race([lookup, sleep(2000).then(() => "waits")]);
      await other.query("COMMIT");
      await lookup;
    } finally {
      other.release();
      await pool.end();
    }

    expect(outcome).toBe("done");
    expect((await store.lookup("key", "new")).byKey?.fingerprint).toBe("new");
  });

  test("conflict with same fingerprint different key", async () => {
    await createTable(store);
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
        expect.stringContaining(
          "lock_timeout = '100ms'; CREATE INDEX idx_fingerprint"
        )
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
          new BunSqlIdempotencyStore(`${POSTGRES_URL}?search_path=${schema}`, {
            max: 2
          })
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

describe("BunSqlIdempotencyStore with the name of another database type", () => {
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
