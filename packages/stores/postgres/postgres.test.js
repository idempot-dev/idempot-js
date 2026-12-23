// packages/stores/postgres/postgres.test.js
// This file runs the shared store adapter test suite via runStoreTests()
// then adds PostgreSQL-specific edge cases not covered by the shared tests.
// See packages/core/tests/store-adapter-suite.js for the shared tests.
import { once } from "node:events";
import { createServer } from "node:net";
import { test } from "tap";
import { PostgresIdempotencyStore } from "@idempot/postgres-store";
import { createFakePgPool } from "./tests/pg-test-helpers.js";
import { runStoreTests } from "../../core/tests/store-adapter-suite.js";

runStoreTests({
  name: "postgres",
  createStore: () => {
    const pool = createFakePgPool();
    return new PostgresIdempotencyStore({ pool });
  }
});

test("PostgresIdempotencyStore - parseRecord handles null response_headers", async (t) => {
  const pool = createFakePgPool();
  const store = new PostgresIdempotencyStore({ pool });

  pool.__store.set("test-key", {
    key: "test-key",
    fingerprint: "test-fp",
    status: "complete",
    response_status: 200,
    response_headers: null,
    response_body: "test",
    expires_at: Date.now() + 60000
  });

  const result = await store.lookup("test-key", "test-fp");
  t.ok(result.byKey.response, "response should exist");
  t.same(
    result.byKey.response.headers,
    {},
    "headers should default to empty object"
  );

  await store.close();
  t.end();
});

test("PostgresIdempotencyStore - lookup does not return expired records", async (t) => {
  const pool = createFakePgPool();
  const store = new PostgresIdempotencyStore({ pool });

  pool.__store.set("expired-key", {
    key: "expired-key",
    fingerprint: "expired-fp",
    status: "complete",
    response_status: 200,
    response_headers: "{}",
    response_body: "{}",
    expires_at: Date.now() - 1000
  });

  const result = await store.lookup("expired-key", "expired-fp");
  t.equal(result.byKey, null, "expired record should not be found by key");
  t.equal(
    result.byFingerprint,
    null,
    "expired record should not be found by fingerprint"
  );

  await store.close();
  t.end();
});

test("PostgresIdempotencyStore - purge runs on every lookup", async (t) => {
  const pool = createFakePgPool();
  const store = new PostgresIdempotencyStore({ pool });

  const purgeCount = () =>
    pool.query
      .getCalls()
      .filter((call) =>
        String(call.args[0]).trim().toUpperCase().startsWith("WITH")
      ).length;

  await store.lookup("key-1", "fp-1");
  await store.lookup("key-1", "fp-1");
  t.equal(
    purgeCount(),
    2,
    "each lookup purges expired rows in the same statement"
  );

  await store.close();
  t.end();
});

test("PostgresIdempotencyStore - purge reclaims expired records", async (t) => {
  const pool = createFakePgPool();
  const store = new PostgresIdempotencyStore({ pool });

  pool.__store.set("expired-key", {
    key: "expired-key",
    fingerprint: "expired-fp",
    status: "complete",
    response_status: 200,
    response_headers: "{}",
    response_body: "{}",
    expires_at: Date.now() - 1000
  });

  // The lookup itself must not return the expired record.
  const result = await store.lookup("expired-key", "expired-fp");
  t.equal(result.byKey, null, "expired record should not be found by key");
  t.equal(
    result.byFingerprint,
    null,
    "expired record should not be found by fingerprint"
  );

  // The purge sweep (triggered in the same lookup) removes it.
  t.equal(
    pool.__store.has("expired-key"),
    false,
    "expired record should be reclaimed by the purge sweep"
  );

  await store.close();
  t.end();
});

test("PostgresIdempotencyStore - lookup with concurrent rows sharing a fingerprint", async (t) => {
  const pool = createFakePgPool();
  const store = new PostgresIdempotencyStore({ pool });

  // Transient concurrent 'processing' rows can share a fingerprint; the
  // disambiguation loop must stop scanning once both matches are found.
  await store.startProcessing("key-1", "shared-fp", 60000);
  await store.startProcessing("key-2", "shared-fp", 60000);

  const result = await store.lookup("key-1", "shared-fp");
  t.equal(result.byKey?.key, "key-1", "key match disambiguated by value");
  t.equal(
    result.byFingerprint?.key,
    "key-1",
    "first fingerprint match is returned"
  );

  await store.close();
  t.end();
});

test("PostgresIdempotencyStore - close calls pool.end", async (t) => {
  const pool = createFakePgPool();
  const store = new PostgresIdempotencyStore({ pool });

  await store.close();

  t.equal(pool.end.calledOnce, true, "pool.end should be called once");
  t.end();
});

test("PostgresIdempotencyStore - startProcessing on existing key throws IdempotencyKeyExistsError", async (t) => {
  const { IdempotencyKeyExistsError } = await import("@idempot/core");
  const pool = createFakePgPool();
  const store = new PostgresIdempotencyStore({ pool });

  await store.startProcessing("dup-key", "fp-1", 60000);

  await t.rejects(
    store.startProcessing("dup-key", "fp-2", 60000),
    IdempotencyKeyExistsError,
    "duplicate insert should throw IdempotencyKeyExistsError"
  );

  await store.close();
  t.end();
});

test("PostgresIdempotencyStore - startProcessing propagates non-constraint driver errors", async (t) => {
  const pool = createFakePgPool();
  const store = new PostgresIdempotencyStore({ pool });

  pool.__insertError = new Error("connection refused");

  await t.rejects(
    store.startProcessing("key", "fp", 60000),
    /connection refused/,
    "transient driver error should propagate unchanged"
  );

  await store.close();
  t.end();
});

test("PostgresIdempotencyStore - startProcessing reclaims an expired row for the same key", async (t) => {
  const { IdempotencyKeyExistsError } = await import("@idempot/core");
  const pool = createFakePgPool();
  const store = new PostgresIdempotencyStore({ pool });

  pool.__store.set("stale-key", {
    key: "stale-key",
    fingerprint: "old-fp",
    status: "complete",
    response_status: 200,
    response_headers: "{}",
    response_body: "old",
    expires_at: Date.now() - 1000
  });

  // Different fingerprint: an expired row must be reclaimable regardless of
  // the old payload, exactly like a purged row would be.
  await store.startProcessing("stale-key", "new-fp", 60000);

  t.ok(pool.__store.has("stale-key"), "row should exist");
  const record = pool.__store.get("stale-key");
  t.equal(record.status, "processing", "reclaimed row must be processing");
  t.equal(
    record.fingerprint,
    "new-fp",
    "reclaimed row carries the new fingerprint"
  );
  t.equal(record.response_status, null, "stale response must be cleared");
  t.equal(record.response_body, null, "stale response body must be cleared");

  // A live row must still be a conflict: the reclaim only touches expired rows.
  await t.rejects(
    store.startProcessing("stale-key", "other-fp", 60000),
    IdempotencyKeyExistsError,
    "live row must still raise IdempotencyKeyExistsError"
  );

  await store.close();
  t.end();
});

// Skips the schema queries, which need a real server.
class OwnedPoolStore extends PostgresIdempotencyStore {
  async initSchema() {}
}

/**
 * Listen on a free port and drop every connection.
 * @param {any} t
 * @returns {Promise<{server: import("node:net").Server, port: number}>}
 */
async function listen(t) {
  const server = createServer((socket) => socket.destroy());
  t.teardown(() => server.close());
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { server, port: server.address().port };
}

test("PostgresIdempotencyStore - passes top-level options to the pool and the dedicated clients", async (t) => {
  const { server, port } = await listen(t);
  const connected = once(server, "connection");
  const store = new OwnedPoolStore({ host: "127.0.0.1", port, max: 3 });
  t.teardown(() => store.close());

  t.match(store.pool.options, { host: "127.0.0.1", port, max: 3 });
  // The pool runs no query here, so only a dedicated client can connect.
  await connected;
});

test("PostgresIdempotencyStore - passes the connection option to the pool and the dedicated clients", async (t) => {
  const { server, port } = await listen(t);
  const connected = once(server, "connection");
  const store = new OwnedPoolStore({
    connection: { host: "127.0.0.1", port, max: 3 }
  });
  t.teardown(() => store.close());

  t.equal(store.pool.options.host, "127.0.0.1");
  t.equal(store.pool.options.max, 3);
  await connected;
});

test("PostgresIdempotencyStore - top-level options take precedence over the connection option", async (t) => {
  const store = new OwnedPoolStore({
    host: "top.example.invalid",
    connection: { host: "nested.example.invalid", max: 3 },
    preparedPoolSize: 0
  });
  t.teardown(() => store.close());

  t.match(store.pool.options, { host: "top.example.invalid", max: 3 });
});

test("PostgresIdempotencyStore - connectionString overrides separate fields, also from the connection option", async (t) => {
  const { server, port } = await listen(t);
  const connected = once(server, "connection");
  const store = new OwnedPoolStore({
    host: "127.0.0.1",
    port: 1,
    connection: { connectionString: `postgres://u:p@127.0.0.1:${port}/x` }
  });
  t.teardown(() => store.close());

  // Only the port in the connection string has a listener.
  await connected;
});

test("PostgresIdempotencyStore - an undefined top-level option keeps the value in the connection option", async (t) => {
  const store = new OwnedPoolStore({
    host: undefined,
    connection: { host: "nested.example.invalid" },
    preparedPoolSize: 0
  });
  t.teardown(() => store.close());

  t.equal(store.pool.options.host, "nested.example.invalid");
});

test("PostgresIdempotencyStore - a failed schema setup causes an unhandled rejection", async (t) => {
  // Replace the listeners of tap, which fail the test on a rejection.
  const listeners = process.listeners("unhandledRejection");
  const rejections = [];
  process.removeAllListeners("unhandledRejection");
  process.on("unhandledRejection", (error) => rejections.push(error));
  t.teardown(() => {
    process.removeAllListeners("unhandledRejection");
    for (const listener of listeners) {
      process.on("unhandledRejection", listener);
    }
  });

  const query = async () => {
    throw new Error("database is down");
  };
  new PostgresIdempotencyStore({ pool: { query } });
  await new Promise((resolve) => setImmediate(resolve));

  t.match(rejections, [{ message: "database is down" }]);
});

test("PostgresIdempotencyStore - operations do not wait for the schema setup", async (t) => {
  const pool = createFakePgPool();
  const { query } = pool;
  let finishSetup;
  const setup = new Promise((resolve) => (finishSetup = resolve));
  const finished = [];
  pool.query = async (sql, params) => {
    const isSetup = sql.trim().startsWith("CREATE");
    if (isSetup) await setup;
    const result = await query(sql, params);
    finished.push(isSetup ? "setup" : "operation");
    return result;
  };
  const store = new PostgresIdempotencyStore({ pool });

  const lookup = store.lookup("key", "fp");
  await new Promise((resolve) => setImmediate(resolve));
  finishSetup();
  await lookup;

  t.equal(finished[0], "operation");
});

test("PostgresIdempotencyStore - a denied setup statement stops the schema setup", async (t) => {
  const pool = createFakePgPool();
  const store = new PostgresIdempotencyStore({ pool });
  // Let the setup from the constructor finish.
  await store.initSchema();
  const { query } = pool;
  const denied = [];
  pool.query = async (sql, params) => {
    if (!sql.trim().startsWith("CREATE")) return query(sql, params);
    denied.push(sql);
    throw Object.assign(new Error("permission denied"), { code: "42501" });
  };

  await t.rejects(store.initSchema(), { code: "42501" });
  t.equal(denied.length, 1);
});

test("PostgresIdempotencyStore - an idle client error in a store-owned pool is thrown", async (t) => {
  const store = new OwnedPoolStore({ preparedPoolSize: 0 });
  t.teardown(() => store.close());

  t.throws(
    () => store.pool.emit("error", new Error("connection lost")),
    /connection lost/
  );
});
