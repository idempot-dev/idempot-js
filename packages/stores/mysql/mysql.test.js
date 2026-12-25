// packages/stores/mysql/mysql.test.js
// This file runs the shared store adapter test suite via runStoreTests()
// then adds MySQL-specific edge cases not covered by the shared tests.
// See packages/core/tests/store-adapter-suite.js for the shared tests.
import { once } from "node:events";
import net from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import sinon from "sinon";
import { test } from "tap";
import { MysqlIdempotencyStore } from "@idempot/mysql-store";
import { createFakeMysqlPool } from "./tests/mysql-test-helpers.js";
import { runStoreTests } from "../../core/tests/store-adapter-suite.js";

/**
 * Seed more expired rows than the purge batch (LIMIT 10) can reclaim, with
 * `targetKey` expiring last so it survives the purge. Only the expiry guard
 * can then hide it, so the lookup below fails if the guard is dropped.
 * @param {object} store
 * @param {string} targetKey
 * @param {string} targetFingerprint
 * @returns {Promise<void>}
 */
async function seedExpiredBacklog(store, targetKey, targetFingerprint) {
  for (let i = 0; i < 20; i++) {
    await store.startProcessing(`backlog-${i}`, `backlog-fp-${i}`, -100000 + i);
  }
  await store.startProcessing(targetKey, targetFingerprint, -1);
}

runStoreTests({
  name: "mysql",
  test,
  createStore: () => {
    const pool = createFakeMysqlPool();
    return new MysqlIdempotencyStore({ pool });
  }
});

test("MysqlIdempotencyStore - parseRecord handles null response_headers", async (t) => {
  const pool = createFakeMysqlPool();
  const store = new MysqlIdempotencyStore({ pool });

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

test("MysqlIdempotencyStore - uses batched lookup when pool supports multiple statements", async (t) => {
  const pool = createFakeMysqlPool();
  pool.config = { connectionConfig: { multipleStatements: true } };
  const store = new MysqlIdempotencyStore({ pool });

  await store.startProcessing("batch-key", "batch-fp", 60000);
  const result = await store.lookup("batch-key", "batch-fp");
  t.equal(result.byKey.key, "batch-key", "batched lookup should find by key");
  t.equal(
    result.byFingerprint.key,
    "batch-key",
    "batched lookup should find by fingerprint"
  );

  // fingerprint matches but key does not
  const byFingerprint = await store.lookup("other-key", "batch-fp");
  t.equal(
    byFingerprint.byFingerprint.key,
    "batch-key",
    "batched lookup should find by fingerprint only"
  );

  // neither matches
  const empty = await store.lookup("no-key", "no-fp");
  t.equal(empty.byKey, null, "batched lookup should miss by key");
  t.equal(
    empty.byFingerprint,
    null,
    "batched lookup should miss by fingerprint"
  );

  await store.close();
  t.end();
});

test("MysqlIdempotencyStore - finds the key and the fingerprint in different rows", async (t) => {
  const store = new MysqlIdempotencyStore({ pool: createFakeMysqlPool() });
  t.teardown(() => store.close());
  await store.startProcessing("key-1", "fp-1", 60000);
  await store.startProcessing("key-2", "fp-2", 60000);

  const { byKey, byFingerprint } = await store.lookup("key-2", "fp-1");
  t.equal(byKey.key, "key-2");
  t.equal(byFingerprint.key, "key-1");
});

test("MysqlIdempotencyStore - expiresAt with a pool that returns large numbers as strings", async (t) => {
  const pool = createFakeMysqlPool();
  const store = new MysqlIdempotencyStore({ pool });
  t.teardown(() => store.close());
  pool.__store.set("key", {
    key: "key",
    fingerprint: "fp",
    status: "processing",
    expires_at: "9999999999999"
  });

  const { byKey } = await store.lookup("key", "fp");
  t.equal(byKey.expiresAt, "9999999999999");
});

test("MysqlIdempotencyStore - does not return expired records", async (t) => {
  const pool = createFakeMysqlPool();
  const store = new MysqlIdempotencyStore({ pool });

  // Negative TTL inserts an already-expired record; the purge may reclaim
  // it and the expiry guard must hide it either way.
  await store.startProcessing("expired-key", "expired-fp", -1000);

  const byKey = await store.lookup("expired-key", "other-fp");
  t.equal(byKey.byKey, null, "expired record should not be found by key");

  await store.startProcessing("expired-key-2", "expired-fp-2", -1000);
  const byFingerprint = await store.lookup("other-key", "expired-fp-2");
  t.equal(
    byFingerprint.byFingerprint,
    null,
    "expired record should not be found by fingerprint"
  );

  await store.close();
  t.end();
});

test("MysqlIdempotencyStore - does not return an expired record the purge could not reclaim", async (t) => {
  const pool = createFakeMysqlPool();
  const store = new MysqlIdempotencyStore({ pool });

  await seedExpiredBacklog(store, "target-key", "target-fp");

  const byKey = await store.lookup("target-key", "other-fp");
  t.equal(
    byKey.byKey,
    null,
    "guard must hide an expired record the purge missed"
  );

  const byFingerprint = await store.lookup("other-key", "target-fp");
  t.equal(
    byFingerprint.byFingerprint,
    null,
    "guard must hide it by fingerprint too"
  );

  await store.close();
  t.end();
});

test("MysqlIdempotencyStore - batched lookup does not return an expired record the purge could not reclaim", async (t) => {
  const pool = createFakeMysqlPool();
  pool.config = { connectionConfig: { multipleStatements: true } };
  const store = new MysqlIdempotencyStore({ pool });

  await seedExpiredBacklog(store, "target-key", "target-fp");

  const byKey = await store.lookup("target-key", "other-fp");
  t.equal(
    byKey.byKey,
    null,
    "batched guard must hide an expired record the purge missed"
  );

  const byFingerprint = await store.lookup("other-key", "target-fp");
  t.equal(
    byFingerprint.byFingerprint,
    null,
    "batched guard must hide it by fingerprint too"
  );

  await store.close();
  t.end();
});

test("MysqlIdempotencyStore - parseRecord returns null for a falsy row", async (t) => {
  const pool = createFakeMysqlPool();
  const store = new MysqlIdempotencyStore({ pool });

  t.equal(store.parseRecord(null), null, "null row should map to null");
  t.equal(
    store.parseRecord(undefined),
    null,
    "undefined row should map to null"
  );

  await store.close();
  t.end();
});

test("MysqlIdempotencyStore - close calls pool.end", async (t) => {
  const pool = createFakeMysqlPool();
  const store = new MysqlIdempotencyStore({ pool });

  await store.close();

  t.equal(pool.end.calledOnce, true, "pool.end should be called once");
  t.end();
});

test("MysqlIdempotencyStore - startProcessing on existing key throws IdempotencyKeyExistsError", async (t) => {
  const { IdempotencyKeyExistsError } = await import("@idempot/core");
  const pool = createFakeMysqlPool();
  const store = new MysqlIdempotencyStore({ pool });

  await store.startProcessing("dup-key", "fp-1", 60000);

  await t.rejects(
    store.startProcessing("dup-key", "fp-2", 60000),
    IdempotencyKeyExistsError,
    "duplicate insert should throw IdempotencyKeyExistsError"
  );

  await store.close();
  t.end();
});

test("MysqlIdempotencyStore - startProcessing propagates non-constraint driver errors", async (t) => {
  const pool = createFakeMysqlPool();
  const store = new MysqlIdempotencyStore({ pool });

  pool.__insertError = new Error("connection refused");

  await t.rejects(
    store.startProcessing("key", "fp", 60000),
    /connection refused/,
    "transient driver error should propagate unchanged"
  );

  await store.close();
  t.end();
});

test("MysqlIdempotencyStore - startProcessing translates message-only duplicate errors", async (t) => {
  const { IdempotencyKeyExistsError } = await import("@idempot/core");
  const pool = createFakeMysqlPool();
  const store = new MysqlIdempotencyStore({ pool });

  // Some mysql drivers omit the code and expose only the message.
  const messageOnly = new Error("Duplicate entry 'key' for key 'PRIMARY'");
  pool.__insertError = messageOnly;

  await t.rejects(
    store.startProcessing("key", "fp", 60000),
    IdempotencyKeyExistsError,
    "message-only duplicate errors should be translated"
  );

  await store.close();
  t.end();
});

test("MysqlIdempotencyStore - startProcessing reclaims an expired row for the same key", async (t) => {
  const { IdempotencyKeyExistsError } = await import("@idempot/core");
  const pool = createFakeMysqlPool();
  const store = new MysqlIdempotencyStore({ pool });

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

const RESPONSE = { status: 200, headers: {}, body: "" };

/**
 * A store with a fake pool, a recorded console.error and fake timers.
 * @param {object} t
 * @returns {{pool: object, store: MysqlIdempotencyStore, log: object, clock: object}}
 */
function setupFixture(t) {
  const clock = sinon.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "Date"]
  });
  const log = sinon.stub(console, "error");
  t.teardown(() => {
    clock.restore();
    log.restore();
  });
  const pool = createFakeMysqlPool();
  return { pool, store: new MysqlIdempotencyStore({ pool }), log, clock };
}

test("MysqlIdempotencyStore - operations share one setup and destroy its connection", async (t) => {
  const { pool, store, log, clock } = setupFixture(t);

  await Promise.all([store.lookup("a", "a"), store.lookup("b", "b")]);
  await store.startProcessing("a", "a", 60000);
  await store.complete("a", RESPONSE);

  t.equal(pool.getConnection.callCount, 1);
  t.equal(pool.__connection.destroy.callCount, 1);
  t.equal(clock.countTimers(), 0, "no timer keeps the process alive");
  t.equal(log.callCount, 0);
});

test("MysqlIdempotencyStore - each operation can start the setup", async (t) => {
  for (const operation of [
    (store) => store.lookup("key", "fp"),
    (store) => store.startProcessing("key", "fp", 60000),
    (store) => store.complete("key", RESPONSE)
  ]) {
    const pool = createFakeMysqlPool();
    await operation(new MysqlIdempotencyStore({ pool })).catch(() => {});
    t.equal(pool.getConnection.callCount, 1);
  }
});

test("MysqlIdempotencyStore - runs the setup again after a failure and logs each cause once", async (t) => {
  const { pool, store, log } = setupFixture(t);
  const refused = Object.assign(new Error(""), { code: "ECONNREFUSED" });
  const denied = Object.assign(new Error("CREATE command denied"), {
    code: "ER_TABLEACCESS_DENIED_ERROR"
  });
  const { getConnection } = pool;

  for (const error of [refused, refused, denied]) {
    pool.getConnection = async () => {
      throw error;
    };
    await t.rejects(store.lookup("key", "fp"), error);
  }
  t.same(
    log.args.map(([, error]) => error),
    [refused, denied]
  );

  pool.getConnection = getConnection;
  await store.lookup("key", "fp");
  t.equal(log.callCount, 2);
});

test("MysqlIdempotencyStore - a stalled setup fails after 5 seconds and loses its connection", async (t) => {
  const { pool, store, log, clock } = setupFixture(t);
  pool.__connection.query = () => new Promise(() => {});

  const lookup = store.lookup("key", "fp");
  lookup.catch(() => {});
  await clock.tickAsync(4999);
  t.equal(pool.__connection.destroy.callCount, 0);
  await clock.tickAsync(1);

  await t.rejects(lookup, /setup of the idempotency store did not finish/);
  t.equal(pool.__connection.destroy.callCount, 1);
  t.equal(log.callCount, 1);
});

test("MysqlIdempotencyStore - returns a connection that arrives after the limit to the pool", async (t) => {
  const { pool, store, clock } = setupFixture(t);
  const arrival = Promise.withResolvers();
  pool.getConnection = () => arrival.promise;

  const lookup = store.lookup("key", "fp");
  lookup.catch(() => {});
  await clock.tickAsync(5000);
  await t.rejects(lookup, /did not finish/);

  arrival.resolve(pool.__connection);
  await clock.tickAsync(0);
  t.equal(pool.__connection.release.callCount, 1);
  t.equal(pool.__connection.query.callCount, 0);
});

test("MysqlIdempotencyStore - ignores a connection attempt that fails after the limit", async (t) => {
  const { pool, store, log, clock } = setupFixture(t);
  const arrival = Promise.withResolvers();
  pool.getConnection = () => arrival.promise;

  const lookup = store.lookup("key", "fp");
  lookup.catch(() => {});
  await clock.tickAsync(5000);
  await t.rejects(lookup, /did not finish/);

  // An unhandled rejection makes tap fail this test.
  arrival.reject(new Error("connect ETIMEDOUT"));
  await clock.tickAsync(0);
  t.equal(log.callCount, 1);
});

test("MysqlIdempotencyStore - the TTL of a claim starts after the setup", async (t) => {
  const { pool, store, clock } = setupFixture(t);
  const arrival = Promise.withResolvers();
  pool.getConnection = () => arrival.promise;

  const claim = store.startProcessing("key", "fp", 60000);
  await clock.tickAsync(3000);
  arrival.resolve(pool.__connection);
  await claim;

  t.equal(pool.__store.get("key").expires_at, 3000 + 60000);
});

test("MysqlIdempotencyStore - names the lock as the cause when the setup stays blocked", async (t) => {
  const { pool, store, log, clock } = setupFixture(t);
  const blocked = Object.assign(new Error("Lock wait timeout exceeded"), {
    code: "ER_LOCK_WAIT_TIMEOUT",
    errno: 1205
  });
  pool.__connection.query = sinon.fake(async (sql) => {
    if (sql.startsWith("SET")) {
      return [{}, undefined];
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
    throw blocked;
  });

  const lookup = store.lookup("key", "fp");
  lookup.catch(() => {});
  await clock.tickAsync(10000);

  await t.rejects(lookup, { message: /did not finish/, cause: blocked });
  t.equal(log.args[0][1].cause.message, blocked.message);
  const attempts = pool.__connection.query.args.filter(([sql]) =>
    sql.startsWith("SHOW INDEX")
  );
  t.equal(attempts.length, 5, "stops at the limit");
});

test("MysqlIdempotencyStore - retries on one connection and names the last lock error", async (t) => {
  const { pool, store, log, clock } = setupFixture(t);
  const errors = [];
  pool.__connection.query = async (sql) => {
    if (sql.startsWith("SET")) {
      return [{}, undefined];
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const errno = errors.length % 2 === 0 ? 1213 : 1205;
    errors.push(Object.assign(new Error("locked"), { errno }));
    throw errors.at(-1);
  };

  const lookup = store.lookup("key", "fp");
  const failure = lookup.catch((error) => error);
  await clock.tickAsync(5000);

  // The limit can end the setup before or after the last attempt fails.
  const position = errors.indexOf((await failure).cause);
  t.ok(position >= 3, "not the first lock error");
  t.equal(pool.getConnection.callCount, 1);
  t.equal(pool.__connection.destroy.callCount, 1);
  t.equal(log.args[0][0], "Failed to set up the idempotency table:");
});

test("MysqlIdempotencyStore - another error ends the setup and destroys its connection", async (t) => {
  const { pool, store, clock } = setupFixture(t);
  const denied = Object.assign(new Error("denied"), { errno: 1142 });
  pool.__connection.query = sinon.fake(async (sql) => {
    if (sql.startsWith("SET")) {
      return [{}, undefined];
    }
    throw denied;
  });

  await t.rejects(store.lookup("key", "fp"), denied);
  t.equal(pool.__connection.query.callCount, 2, "does not try again");
  t.equal(pool.__connection.destroy.callCount, 1);
  t.equal(clock.countTimers(), 0);
});

test("MysqlIdempotencyStore - the limit of the setup keeps the process running", async (t) => {
  const timers = sinon.spy(globalThis, "setTimeout");
  t.teardown(() => timers.restore());
  const pool = createFakeMysqlPool();
  pool.__connection.query = () => new Promise(() => {});
  const store = new MysqlIdempotencyStore({ pool });

  const lookup = store.lookup("key", "fp");
  lookup.catch(() => {});
  const limit = timers.getCalls().find(({ args }) => args[1] === 5000);
  t.equal(limit.returnValue.hasRef(), true);

  await store.close();
  await t.rejects(lookup, /store is closed/);
});

test("MysqlIdempotencyStore - runs the setup again after a deadlock", async (t) => {
  const { pool, store, log } = setupFixture(t);
  const { query } = pool.__connection;
  let deadlocks = 1;
  pool.__connection.query = async (sql) => {
    if (sql.startsWith("SHOW INDEX") && deadlocks-- > 0) {
      throw Object.assign(new Error("Deadlock found"), { errno: 1213 });
    }
    return query(sql);
  };

  t.equal((await store.lookup("key", "fp")).byKey, null);
  t.equal(deadlocks, -1);
  t.equal(log.callCount, 0);
});

test("MysqlIdempotencyStore - close ends a setup before it ends the pool", async (t) => {
  const { pool, store, log } = setupFixture(t);
  pool.__connection.query = sinon.fake(() => new Promise(() => {}));
  const lookup = store.lookup("key", "fp");
  lookup.catch(() => {});
  await pool.getConnection.lastCall.returnValue;

  await store.close();

  await t.rejects(lookup, /store is closed/);
  t.ok(pool.__connection.destroy.calledBefore(pool.end));
  t.equal(log.callCount, 0);
});

test("MysqlIdempotencyStore - reports the columns that are not the first column of an index", async (t) => {
  const { pool, log } = setupFixture(t);
  pool.__connection.query = async (sql) =>
    sql.startsWith("SHOW INDEX")
      ? [
          [
            { Column_name: "key", Seq_in_index: 1 },
            { Column_name: "fingerprint", Seq_in_index: 2 }
          ],
          []
        ]
      : [{}, undefined];
  const store = new MysqlIdempotencyStore({ pool, tableName: "my_records" });

  await store.lookup("key", "fp");
  t.same(log.args, [
    [
      "The idempotency store is slower, because the table my_records has no index on: fingerprint, expires_at"
    ]
  ]);
});

test("MysqlIdempotencyStore - does not report indexes after close", async (t) => {
  const { pool, store, log, clock } = setupFixture(t);
  const indexes = Promise.withResolvers();
  pool.__connection.query = async (sql) =>
    sql.startsWith("SHOW INDEX") ? indexes.promise : [{}, undefined];
  const lookup = store.lookup("key", "fp");
  lookup.catch(() => {});
  await clock.tickAsync(0);

  await store.close();
  indexes.resolve([[], []]);
  await clock.tickAsync(0);

  await t.rejects(lookup, /store is closed/);
  t.equal(log.callCount, 0);
});

test("MysqlIdempotencyStore - the constructor opens no connection", async (t) => {
  let connections = 0;
  const server = net.createServer((socket) => {
    connections++;
    socket.destroy();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const store = new MysqlIdempotencyStore({
    host: "127.0.0.1",
    port: server.address().port
  });
  t.teardown(async () => {
    await store.close();
    server.close();
  });

  await sleep(100);
  t.equal(connections, 0);

  await t.rejects(store.lookup("key", "fp"));
  t.equal(connections, 1, "the first operation connects");
});

test("MysqlIdempotencyStore - limits connection attempts to 4 seconds by default", async (t) => {
  const uri = "mysql://u@db.example.invalid/x";
  for (const [options, expected] of [
    [{ host: "db.example.invalid" }, 4000],
    [{ connectionString: uri }, 4000],
    [{ connectTimeout: undefined }, 4000],
    [{ connectTimeout: 7000 }, 7000],
    [{ connection: { connectTimeout: 7000 } }, 7000],
    [{ connectionString: `${uri}?connectTimeout=7000` }, 7000],
    [{ connection: { uri: `${uri}?connectTimeout=7000` } }, 7000]
  ]) {
    const store = new MysqlIdempotencyStore(options);
    t.equal(
      store.pool.pool.config.connectionConfig.connectTimeout,
      expected,
      JSON.stringify(options)
    );
    await store.close();
  }
});

test("MysqlIdempotencyStore - passes connectionString to mysql2", async (t) => {
  const store = new MysqlIdempotencyStore({
    connectionString: "mysql://u:p@db.example.invalid:3999/x"
  });
  t.teardown(() => store.close());

  t.match(store.pool.pool.config.connectionConfig, {
    host: "db.example.invalid",
    port: 3999,
    user: "u",
    password: "p",
    database: "x",
    multipleStatements: true
  });
});

test("MysqlIdempotencyStore - passes top-level options to mysql2", async (t) => {
  const store = new MysqlIdempotencyStore({
    host: "db.example.invalid",
    connectionLimit: 3
  });
  t.teardown(() => store.close());

  t.equal(store.pool.pool.config.connectionConfig.host, "db.example.invalid");
  t.equal(store.pool.pool.config.connectionLimit, 3);
});

test("MysqlIdempotencyStore - passes the connection option to mysql2", async (t) => {
  const store = new MysqlIdempotencyStore({
    connection: { host: "db.example.invalid", connectionLimit: 3 }
  });
  t.teardown(() => store.close());

  t.equal(store.pool.pool.config.connectionConfig.host, "db.example.invalid");
  t.equal(store.pool.pool.config.connectionLimit, 3);
});

test("MysqlIdempotencyStore - top-level options take precedence over the connection option", async (t) => {
  const store = new MysqlIdempotencyStore({
    connectionString: "mysql://top.example.invalid/x",
    connectionLimit: 3,
    connection: {
      uri: "mysql://nested.example.invalid/y",
      connectionLimit: 5,
      queueLimit: 7
    }
  });
  t.teardown(() => store.close());

  t.match(store.pool.pool.config, {
    connectionConfig: { host: "top.example.invalid", database: "x" },
    connectionLimit: 3,
    queueLimit: 7
  });
});

test("MysqlIdempotencyStore - accepts uri in the connection option", async (t) => {
  const store = new MysqlIdempotencyStore({
    connection: { uri: "mysql://nested.example.invalid/y" }
  });
  t.teardown(() => store.close());

  t.equal(
    store.pool.pool.config.connectionConfig.host,
    "nested.example.invalid"
  );
});

test("MysqlIdempotencyStore - separate fields override connectionString, also from the connection option", async (t) => {
  const store = new MysqlIdempotencyStore({
    connectionString: "mysql://u:p@string.example.invalid/x",
    connection: { host: "field.example.invalid" }
  });
  t.teardown(() => store.close());

  t.match(store.pool.pool.config.connectionConfig, {
    host: "field.example.invalid",
    user: "u",
    database: "x"
  });
});

test("MysqlIdempotencyStore - an undefined top-level option keeps the value in the connection option", async (t) => {
  const store = new MysqlIdempotencyStore({
    connectionString: undefined,
    host: undefined,
    connection: { uri: "mysql://u@string.example.invalid/x", host: "nested" }
  });
  t.teardown(() => store.close());

  t.match(store.pool.pool.config.connectionConfig, {
    host: "nested",
    user: "u"
  });
});
