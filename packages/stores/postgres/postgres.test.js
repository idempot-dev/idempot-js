// packages/stores/postgres/postgres.test.js
// This file runs the shared store adapter test suite via runStoreTests()
// then adds PostgreSQL-specific edge cases not covered by the shared tests.
// See packages/core/tests/store-adapter-suite.js for the shared tests.
import { once } from "node:events";
import { createServer } from "node:net";
import sinon from "sinon";
import { test } from "tap";
import { withResilience } from "@idempot/core";
import { PostgresIdempotencyStore } from "@idempot/postgres-store";
import { PreparedStatementPool } from "./prepared-statement-pool.js";
import { createFakePgPool } from "./tests/pg-test-helpers.js";
import { runStoreTests } from "../../core/tests/store-adapter-suite.js";

runStoreTests({
  name: "postgres",
  test,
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

test("PostgresIdempotencyStore - parseRecord reads the object that pg returns for a JSON column", async (t) => {
  const store = new PostgresIdempotencyStore({ pool: createFakePgPool() });

  t.same(
    store.parseRecord({
      response_status: 200,
      response_headers: { "content-type": "text/plain" }
    }).response.headers,
    { "content-type": "text/plain" }
  );
});

test("PostgresIdempotencyStore - parseRecord reads the BIGINT text that pg returns", async (t) => {
  const store = new PostgresIdempotencyStore({ pool: createFakePgPool() });

  t.equal(
    store.parseRecord({ expires_at: "1766570000000" }).expiresAt,
    1766570000000
  );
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

test("PostgresIdempotencyStore - finds the key and the fingerprint in different rows", async (t) => {
  const store = new PostgresIdempotencyStore({ pool: createFakePgPool() });
  t.teardown(() => store.close());
  await store.startProcessing("key-1", "fp-1", 60000);
  await store.startProcessing("key-2", "fp-2", 60000);

  const { byKey, byFingerprint } = await store.lookup("key-2", "fp-1");
  t.equal(byKey.key, "key-2");
  t.equal(byFingerprint.key, "key-1");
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

test("PostgresIdempotencyStore - a duplicate key error without a code", async (t) => {
  const pool = createFakePgPool();
  const store = new PostgresIdempotencyStore({ pool });
  t.teardown(() => store.close());
  const duplicate = new Error(
    'duplicate key value violates unique constraint "idempotency_records_pkey"'
  );
  pool.__insertError = duplicate;

  const error = await store
    .startProcessing("key", "fp", 60000)
    .catch((error) => error);
  t.equal(error, duplicate);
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

// A setup statement that locks the table is one DO command with a lock limit.
const LOCKING_COMMAND =
  /^DO 'BEGIN\s+PERFORM set_config\(''lock_timeout'', [^;]* (?:1000\)[^;]*;\s+(?=IF )|100\)[^;]*;\s+(?=CREATE INDEX))(.*);\s+END'$/s;

/**
 * @param {string | {text: string}} statement
 * @returns {string} the SQL without the lock timeout of the setup
 */
function sqlText(statement) {
  return (statement.text ?? statement).replace(LOCKING_COMMAND, "$1");
}

// Skips the schema queries, which need a real server.
class OwnedPoolStore extends PostgresIdempotencyStore {
  async initSchema() {}
}

/**
 * Listen on a free port. By default, drop every connection.
 * @param {any} t
 * @param {(socket: import("node:net").Socket) => void} [onConnection]
 * @returns {Promise<{server: import("node:net").Server, port: number}>}
 */
async function listen(t, onConnection = (socket) => socket.destroy()) {
  const server = createServer(onConnection);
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

test("PostgresIdempotencyStore - a failed schema setup does not cause an unhandled rejection", async (t) => {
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

  const logged = t.capture(console, "error");
  const query = async () => {
    throw new Error("database is down");
  };
  new PostgresIdempotencyStore({ pool: { query } });
  await new Promise((resolve) => setImmediate(resolve));

  t.same(rejections, []);
  t.match(logged(), [
    { args: [/Failed to set up/, { message: "database is down" }] }
  ]);
});

test("PostgresIdempotencyStore - operations wait for the schema setup", async (t) => {
  const pool = createFakePgPool();
  const { query } = pool;
  let finishSetup;
  const setup = new Promise((resolve) => (finishSetup = resolve));
  const finished = [];
  pool.query = async (sql, params) => {
    const [keyword] = /CREATE TABLE|^WITH/.exec(sqlText(sql)) ?? [];
    if (keyword === "CREATE TABLE") {
      await setup;
    }
    const result = await query(sql, params);
    if (keyword) {
      finished.push(keyword);
    }
    return result;
  };
  const store = new PostgresIdempotencyStore({ pool });

  const lookup = store.lookup("key", "fp");
  await new Promise((resolve) => setImmediate(resolve));
  finishSetup();
  await lookup;

  // The lookup is the only statement that starts with WITH.
  t.same(finished, ["CREATE TABLE", "WITH"]);
});

test("PostgresIdempotencyStore - operations retry a failed schema setup", async (t) => {
  t.capture(console, "error");
  const pool = createFakePgPool();
  const { query } = pool;
  let down = true;
  let tableExists = false;
  pool.query = async (sql, params) => {
    if (down) {
      throw new Error("database is down");
    }
    if (sqlText(sql).includes("CREATE TABLE")) {
      tableExists = true;
    }
    if (!tableExists && sqlText(sql).includes(".idempotency_records\n")) {
      throw new Error("the table does not exist");
    }
    return query(sql, params);
  };
  const store = new PostgresIdempotencyStore({ pool });

  await t.rejects(store.lookup("key", "fp"), /database is down/);
  down = false;
  await store.startProcessing("key", "fp", 60000);

  t.equal((await store.lookup("key", "fp")).byKey.status, "processing");
});

// The user cannot create the table (42501), another instance created it at the
// same time (23505), or pg-native in pipeline mode reports no code.
for (const code of ["42501", "23505", undefined]) {
  test(`PostgresIdempotencyStore - uses a table that exists when CREATE TABLE fails with ${code}`, async (t) => {
    const logged = t.capture(console, "error");
    const pool = createFakePgPool();
    const { query } = pool;
    let failed = false;
    pool.query = async (sql, params) => {
      if (sqlText(sql).includes("CREATE TABLE")) {
        failed = true;
        throw Object.assign(new Error("setup failed"), { code });
      }
      if (failed && sqlText(sql).includes("to_regclass")) {
        return { rows: [{ name: "idempotency_records" }] };
      }
      return query(sql, params);
    };
    const store = new PostgresIdempotencyStore({ pool });

    t.equal((await store.lookup("key", "fp")).byKey, null);
    t.ok(failed);
    t.equal(logged().length, 0);
  });
}

/**
 * A fake pool in which CREATE TABLE waits too long for its lock.
 * @param {any} t
 * @param {number} failures - the number of attempts that fail
 */
function createLockedPool(t, failures) {
  const clock = sinon.useFakeTimers({ toFake: ["Date"] });
  t.teardown(() => clock.restore());
  const pool = createFakePgPool();
  const { query } = pool;
  pool.attempts = 0;
  pool.query = async (sql, params) => {
    if (sqlText(sql).includes("CREATE TABLE") && pool.attempts++ < failures) {
      clock.tick(1000);
      const error = new Error("canceling statement due to lock timeout");
      throw Object.assign(error, { code: "55P03" });
    }
    return query(sql, params);
  };
  pool.clock = clock;
  return pool;
}

test("PostgresIdempotencyStore - tries again while another instance creates the table", async (t) => {
  const logged = t.capture(console, "error");
  const pool = createLockedPool(t, 3);
  const store = new PostgresIdempotencyStore({ pool });

  t.equal((await store.lookup("key", "fp")).byKey, null);
  t.equal(pool.attempts, 4);
  t.equal(logged().length, 0);
});

test("PostgresIdempotencyStore - reports the lock when CREATE TABLE stays blocked", async (t) => {
  const logged = t.capture(console, "error");
  const pool = createLockedPool(t, Infinity);
  const store = new PostgresIdempotencyStore({ pool });

  await t.rejects(store.lookup("key", "fp"), { code: "55P03" });
  t.equal(pool.attempts, 4, "stops after 4 seconds");
  t.match(logged()[0].args[1], { code: "55P03" });
});

test("PostgresIdempotencyStore - the time for CREATE TABLE includes a slow start", async (t) => {
  t.capture(console, "error");
  const pool = createLockedPool(t, Infinity);
  const { query } = pool;
  let slow = true;
  pool.query = async (sql, params) => {
    if (slow) {
      pool.clock.tick(2000);
    }
    slow = false;
    return query(sql, params);
  };
  const store = new PostgresIdempotencyStore({ pool });

  await t.rejects(store.lookup("key", "fp"), { code: "55P03" });
  t.equal(pool.attempts, 2);
});

test("PostgresIdempotencyStore - reports each new cause of a failed setup one time", async (t) => {
  const logged = t.capture(console, "error");
  const down = Object.assign(new Error(""), { code: "ECONNREFUSED" });
  const denied = Object.assign(new Error("permission denied"), {
    code: "42501"
  });
  let failure = down;
  const query = async () => {
    throw failure;
  };
  const store = new PostgresIdempotencyStore({ pool: { query } });

  await t.rejects(store.lookup("key", "fp"), down);
  await t.rejects(store.startProcessing("key", "fp", 60000), down);
  failure = denied;
  await t.rejects(store.lookup("key", "fp"), denied);
  await t.rejects(store.complete("key", { status: 200 }), denied);

  t.same(
    logged().map(({ args }) => args[1].code),
    ["ECONNREFUSED", "42501"]
  );
});

/**
 * An error with a field that a database client could add.
 * @param {string} message
 * @returns {Error}
 */
function errorWithSecret(message) {
  return Object.assign(new Error(message), {
    code: "XX000",
    client: { password: "secret" }
  });
}

test("PostgresIdempotencyStore - reports a failed setup with only the safe fields", async (t) => {
  const logged = t.capture(console, "error");
  const failure = errorWithSecret("database is down");
  const query = () => Promise.reject(failure);
  const store = new PostgresIdempotencyStore({ pool: { query } });

  await t.rejects(store.lookup("key", "fp"), failure);

  const [message, error] = logged()[0].args;
  t.equal(message, "Failed to set up the idempotency schema:");
  t.equal(error.message, "database is down");
  t.equal(error.code, "XX000");
  t.equal(error.client, undefined);
});

test("PostgresIdempotencyStore - the middleware does not report a failed setup again", async (t) => {
  const logged = t.capture(console, "error");
  const query = async () => {
    throw new Error("database is down");
  };
  const { store } = withResilience(
    new PostgresIdempotencyStore({ pool: { query } }),
    { maxRetries: 1 }
  );

  await t.rejects(store.lookup("key", "fp"), /database is down/);
  await t.rejects(store.lookup("key", "fp"), /database is down/);

  t.strictSame(
    logged().map(({ args }) => args[0]),
    ["Failed to set up the idempotency schema:"]
  );
});

test("PostgresIdempotencyStore - does not report a setup that close ended", async (t) => {
  const logged = t.capture(console, "error");
  const pool = createFakePgPool();
  let fail;
  pool.query = () => new Promise((resolve, reject) => (fail = reject));
  const store = new PostgresIdempotencyStore({ pool });

  await store.close();
  fail(new Error("Cannot use a pool after calling end on the pool"));
  await new Promise((resolve) => setImmediate(resolve));

  t.equal(logged().length, 0);
});

test("PostgresIdempotencyStore - reports why CREATE TABLE failed when the table is missing", async (t) => {
  t.capture(console, "error");
  const pool = createFakePgPool();
  const { query } = pool;
  pool.query = async (sql, params) => {
    if (sqlText(sql).includes("CREATE TABLE")) {
      throw Object.assign(new Error("permission denied"), { code: "42501" });
    }
    return query(sql, params);
  };
  const store = new PostgresIdempotencyStore({ pool });

  await t.rejects(store.lookup("key", "fp"), { code: "42501" });
});

test("PostgresIdempotencyStore - an idle client error in a store-owned pool is not thrown", async (t) => {
  const store = new OwnedPoolStore({ preparedPoolSize: 0 });
  t.teardown(() => store.close());

  t.doesNotThrow(() => store.pool.emit("error", new Error("connection lost")));
});

test("PostgresIdempotencyStore - a setup that gets no reply does not block later operations", async (t) => {
  const clock = sinon.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  t.teardown(() => clock.restore());
  const pool = createFakePgPool();
  const { query } = pool;
  let loseReply;
  pool.query = (sql, params) => {
    if (loseReply) {
      return query(sql, params);
    }
    return new Promise((resolve, reject) => (loseReply = reject));
  };
  t.capture(console, "error");
  const store = new PostgresIdempotencyStore({ pool });

  const waiting = store.lookup("key", "fp");
  clock.tick(5000);
  t.equal((await store.lookup("key", "fp")).byKey, null);
  await t.rejects(waiting, /not finish in 5000 ms/);

  // The late failure of the first setup must not discard the second one.
  loseReply(new Error("connection lost"));
  await new Promise((resolve) => setImmediate(resolve));
  const { callCount } = query;
  await store.lookup("key", "fp");
  t.equal(query.callCount, callCount + 1, "the setup does not run again");
});

test("PostgresIdempotencyStore - a late setup also releases the operations that wait for the next setup", async (t) => {
  const clock = sinon.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  t.teardown(() => clock.restore());
  t.capture(console, "error");
  const pool = createFakePgPool();
  const { query } = pool;
  let finishFirst;
  const first = new Promise((resolve) => (finishFirst = resolve));
  const stalled = [first, new Promise(() => {})];
  pool.query = async (sql, params) => {
    await stalled.shift();
    return query(sql, params);
  };
  const store = new PostgresIdempotencyStore({ pool });

  clock.tick(5000);
  const waiting = store.lookup("key", "fp");
  finishFirst();
  await new Promise((resolve) => setImmediate(resolve));
  clock.tick(5000);
  t.equal((await waiting).byKey, null);
});

test("PostgresIdempotencyStore - a setup that finishes after the timeout does not run again", async (t) => {
  const clock = sinon.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  t.teardown(() => clock.restore());
  const pool = createFakePgPool();
  const { query } = pool;
  let finishSetup;
  const setup = new Promise((resolve) => (finishSetup = resolve));
  let creates = 0;
  pool.query = async (sql, params) => {
    if (sqlText(sql).includes("CREATE TABLE")) {
      creates += 1;
      await setup;
    }
    return query(sql, params);
  };
  const store = new PostgresIdempotencyStore({ pool });

  t.capture(console, "error");
  const claim = store.startProcessing("key", "fp", 60000);
  clock.tick(5000);
  await t.rejects(claim, /not finish in 5000 ms/);

  finishSetup();
  await new Promise((resolve) => setImmediate(resolve));
  await store.startProcessing("key", "fp", 60000);
  t.equal(creates, 1);
});

test("PostgresIdempotencyStore - the setup fails when the user cannot read the table", async (t) => {
  const logged = t.capture(console, "error");
  const pool = createFakePgPool();
  const statements = [];
  pool.query = async (sql) => {
    statements.push(sqlText(sql).trim());
    // The query finds no right to read the table.
    if (sqlText(sql).includes("has_any_column_privilege")) {
      return { rows: [{}] };
    }
    return { rows: [], rowCount: 0 };
  };
  const store = new PostgresIdempotencyStore({ pool, schema: "app" });

  await t.rejects(store.lookup("key", "fp"), { code: "42501" });
  t.equal(logged().length, 1);
  t.notOk(
    statements.some((statement) => statement.startsWith("WITH")),
    "no lookup runs before the setup is done"
  );
});

test("PostgresIdempotencyStore - the wait for the schema setup does not use up the TTL", async (t) => {
  const { IdempotencyKeyExistsError } = await import("@idempot/core");
  const clock = sinon.useFakeTimers({ toFake: ["Date"] });
  t.teardown(() => clock.restore());
  const pool = createFakePgPool();
  const { query } = pool;
  let finishSetup;
  const setup = new Promise((resolve) => (finishSetup = resolve));
  pool.query = async (sql, params) => {
    if (sqlText(sql).includes("CREATE TABLE")) {
      await setup;
    }
    return query(sql, params);
  };
  const store = new PostgresIdempotencyStore({ pool });

  const claim = store.startProcessing("key", "fp", 1000);
  clock.tick(2000);
  finishSetup();
  await claim;

  await t.rejects(
    store.startProcessing("key", "fp", 1000),
    IdempotencyKeyExistsError
  );
});

test("PostgresIdempotencyStore - a stalled connection releases the only slot of the pool", async (t) => {
  t.capture(console, "error");
  const { port, server } = await listen(t, () => {});
  const store = new PostgresIdempotencyStore({
    host: "127.0.0.1",
    port,
    max: 1,
    preparedPoolSize: 0,
    connectionTimeoutMillis: 50
  });
  t.teardown(() => store.close());

  await t.rejects(store.lookup("key", "fp"), /timeout/);
  const retried = once(server, "connection");
  await t.rejects(store.lookup("key", "fp"), /timeout/);
  await retried;
});

test("PostgresIdempotencyStore - limits the time of each setup statement", async (t) => {
  const pool = createFakePgPool();
  const store = new PostgresIdempotencyStore({ pool });
  await store.lookup("key", "fp");
  await new Promise((resolve) => setImmediate(resolve));

  const setup = pool.query
    .getCalls()
    .map(({ args }) => args[0])
    .filter((statement) => sqlText(statement).includes("CREATE "));
  t.equal(setup.length, 3, "the table and two indexes");
  t.ok(setup.every(({ query_timeout }) => query_timeout === 5000));
  t.ok(setup.every(({ text }) => LOCKING_COMMAND.test(text)));
});

test("PostgresIdempotencyStore - the setup keeps a shorter query_timeout of the application", async (t) => {
  for (const [query_timeout, expected] of [
    [100, 100],
    [60000, 5000]
  ]) {
    const pool = createFakePgPool();
    pool.options = { query_timeout };
    const store = new PostgresIdempotencyStore({ pool });
    await store.lookup("key", "fp");

    t.equal(pool.query.firstCall.args[0].query_timeout, expected);
  }
});

test("PostgresIdempotencyStore - limits the time to connect, unless the application sets it", async (t) => {
  const store = new OwnedPoolStore({ preparedPoolSize: 0 });
  const custom = new OwnedPoolStore({
    preparedPoolSize: 0,
    connectionTimeoutMillis: 0
  });
  t.teardown(() => Promise.all([store.close(), custom.close()]));

  t.equal(store.pool.options.connectionTimeoutMillis, 5000);
  t.equal(custom.pool.options.connectionTimeoutMillis, 0);
});

test("PostgresIdempotencyStore - an undefined nested connection timeout keeps the default", async (t) => {
  const store = new OwnedPoolStore({
    preparedPoolSize: 0,
    connection: { connectionTimeoutMillis: undefined }
  });
  t.teardown(() => store.close());

  t.equal(store.pool.options.connectionTimeoutMillis, 5000);
});

test("PostgresIdempotencyStore - a dedicated client that gets no reply does not block close", async (t) => {
  const { port, server } = await listen(t, () => {});
  const clock = sinon.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  t.teardown(() => clock.restore());
  const connected = once(server, "connection");
  const store = new OwnedPoolStore({
    host: "127.0.0.1",
    port,
    preparedPoolSize: 1
  });
  await connected;

  clock.tick(5000);
  await t.resolves(store.close());
});

test("PostgresIdempotencyStore - a dedicated client waits for the schema setup", async (t) => {
  let finishSetup;
  const setup = new Promise((resolve) => (finishSetup = resolve));
  class SlowSetupStore extends PostgresIdempotencyStore {
    initSchema() {
      return setup;
    }
  }
  const store = new SlowSetupStore({ preparedPoolSize: 0 });
  t.teardown(() => store.close());
  const query = sinon.fake.resolves({ rows: [], rowCount: 0 });
  store.preparedPool = { query, end: async () => {} };

  const lookup = store.lookup("key", "fp");
  await new Promise((resolve) => setImmediate(resolve));
  t.equal(query.callCount, 0);

  finishSetup();
  await lookup;
  t.equal(query.callCount, 1);
});

/**
 * A fake pool for a database that has some of the objects.
 * @param {string[]} existing - names of the table and the indexes that exist
 * @param {(sql: string) => any} [onIndex] - runs for each CREATE INDEX
 */
function createProvisionedPool(existing, onIndex = () => {}) {
  const pool = createFakePgPool();
  const { query } = pool;
  pool.creates = [];
  pool.query = async (sql, params) => {
    const text = sqlText(sql).trim();
    if (text.includes("to_regclass")) {
      return { rows: existing.map((name) => ({ name })) };
    }
    if (text.includes("CREATE ")) {
      pool.creates.push(text);
    }
    if (text.includes("CREATE INDEX")) {
      await onIndex(text);
    }
    return query(sql, params);
  };
  return pool;
}

test("PostgresIdempotencyStore - runs no CREATE statement when the schema is complete", async (t) => {
  const pool = createProvisionedPool([
    "idempotency_records",
    "idx_fingerprint",
    "idx_expires_at"
  ]);
  const store = new PostgresIdempotencyStore({ pool });
  await store.lookup("key", "fp");
  await new Promise((resolve) => setImmediate(resolve));

  t.same(pool.creates, []);
});

test("PostgresIdempotencyStore - creates only the index that is missing", async (t) => {
  const pool = createProvisionedPool(["idempotency_records", "idx_expires_at"]);
  const store = new PostgresIdempotencyStore({ pool, schema: "app" });
  await store.lookup("key", "fp");
  await new Promise((resolve) => setImmediate(resolve));

  t.same(pool.creates, [
    'CREATE INDEX idx_fingerprint ON "app".idempotency_records(fingerprint)'
  ]);
});

test("PostgresIdempotencyStore - operations do not wait for the indexes", async (t) => {
  const pool = createProvisionedPool(
    ["idempotency_records"],
    () => new Promise(() => {})
  );
  const store = new PostgresIdempotencyStore({ pool });

  t.equal((await store.lookup("key", "fp")).byKey, null);
  t.equal(pool.creates.length, 1);
});

test("PostgresIdempotencyStore - a late setup and its retry create the indexes one time", async (t) => {
  const clock = sinon.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  t.teardown(() => clock.restore());
  t.capture(console, "error");
  const pool = createProvisionedPool(["idempotency_records"]);
  const { query } = pool;
  let finish;
  const reply = new Promise((resolve) => (finish = resolve));
  pool.query = async (sql, params) => {
    if (sqlText(sql).includes("to_regclass")) {
      await reply;
    }
    return query(sql, params);
  };
  const store = new PostgresIdempotencyStore({ pool });

  clock.tick(5000);
  const lookup = store.lookup("key", "fp");
  finish();
  await lookup;
  await new Promise((resolve) => setImmediate(resolve));

  t.equal(pool.creates.length, 2);
});

test("PostgresIdempotencyStore - works without the indexes and reports it one time", async (t) => {
  const logged = t.capture(console, "error");
  const pool = createProvisionedPool(["idempotency_records"], () => {
    throw new Error("canceling statement due to lock timeout");
  });
  const store = new PostgresIdempotencyStore({ pool });
  await store.lookup("key", "fp");
  await new Promise((resolve) => setImmediate(resolve));
  await store.lookup("key", "fp");

  t.equal(pool.creates.length, 2);
  const messages = logged();
  t.equal(messages.length, 1);
  t.match(messages[0].args, [
    /missing: idx_fingerprint, idx_expires_at/,
    { message: /lock timeout/ }
  ]);
});

test("PostgresIdempotencyStore - reports a missing index with only the safe fields", async (t) => {
  const logged = t.capture(console, "error");
  const failure = errorWithSecret("canceling statement due to lock timeout");
  const pool = createProvisionedPool(["idempotency_records"], () => {
    throw failure;
  });
  const store = new PostgresIdempotencyStore({ pool });
  await store.lookup("key", "fp");
  await new Promise((resolve) => setImmediate(resolve));

  const [, error] = logged()[0].args;
  t.equal(error.message, "canceling statement due to lock timeout");
  t.equal(error.code, "XX000");
  t.equal(error.client, undefined);
});

test("PostgresIdempotencyStore - does not report an index that another instance created", async (t) => {
  const logged = t.capture(console, "error");
  const existing = ["idempotency_records"];
  const pool = createProvisionedPool(existing, (sql) => {
    existing.push(/idx_\w+/.exec(sql)[0]);
    throw new Error("duplicate key value");
  });
  const store = new PostgresIdempotencyStore({ pool });
  await store.lookup("key", "fp");
  await new Promise((resolve) => setImmediate(resolve));

  t.equal(pool.creates.length, 2);
  t.equal(logged().length, 0);
});

test("PostgresIdempotencyStore - a connection lost while the indexes are created is not thrown", async (t) => {
  const pool = createProvisionedPool(["idempotency_records"], () => {
    pool.query = async () => {
      throw new Error("connection lost");
    };
    throw new Error("connection lost");
  });
  const store = new PostgresIdempotencyStore({ pool });
  // tap fails the test on an unhandled rejection.
  await t.resolves(store.initSchema());
  await new Promise((resolve) => setImmediate(resolve));
});

/**
 * A store with a dedicated client that loses its connection in one statement.
 * @param {string} name - of the statement
 * @param {{written: boolean}} options - whether the server ran the statement
 */
async function createStoreWithLostConnection(name, { written }) {
  const pool = createFakePgPool();
  const store = new PostgresIdempotencyStore({ pool });
  const client = {
    on: () => {},
    connect: async () => {},
    end: async () => {},
    query: async (statement) => {
      const run = () => pool.query(statement, statement.values);
      if (statement.name !== name) {
        return run();
      }
      if (written) {
        await run();
      }
      throw new Error("Connection terminated unexpectedly");
    }
  };
  store.preparedPool = new PreparedStatementPool({
    clientFactory: () => client,
    size: 1
  });
  // The client becomes ready.
  await new Promise((resolve) => setImmediate(resolve));
  return { store, records: pool.__store };
}

test("PostgresIdempotencyStore - connection lost after the claim of a new key", async (t) => {
  const { store, records } = await createStoreWithLostConnection(
    "idempotency_insert",
    { written: true }
  );

  await t.rejects(store.startProcessing("key", "fp", 60000), {
    message: "Connection terminated unexpectedly"
  });
  t.equal(records.get("key").fingerprint, "fp");
});

test("PostgresIdempotencyStore - connection lost after the claim of an expired key", async (t) => {
  const { store, records } = await createStoreWithLostConnection(
    "idempotency_reclaim",
    { written: true }
  );
  records.set("key", { key: "key", fingerprint: "old", expires_at: 0 });

  await t.rejects(store.startProcessing("key", "fp", 60000), {
    message: "Connection terminated unexpectedly"
  });
  t.equal(records.get("key").fingerprint, "fp");
});

test("PostgresIdempotencyStore - connection lost before the claim", async (t) => {
  const { store, records } = await createStoreWithLostConnection(
    "idempotency_insert",
    { written: false }
  );

  // The store cannot know that the server did not run the statement.
  await t.rejects(store.startProcessing("key", "fp", 60000), {
    message: "Connection terminated unexpectedly"
  });
  t.equal(records.size, 0);
});

test("PostgresIdempotencyStore - connection lost before the response is saved", async (t) => {
  const { store, records } = await createStoreWithLostConnection(
    "idempotency_update",
    { written: false }
  );
  await store.startProcessing("key", "fp", 60000);

  await store.complete("key", { status: 200, headers: {}, body: "ok" });
  t.equal(records.get("key").status, "complete");
});

test("PostgresIdempotencyStore - connection lost during a lookup", async (t) => {
  const { store } = await createStoreWithLostConnection("idempotency_lookup", {
    written: false
  });
  await store.startProcessing("key", "fp", 60000);

  t.equal((await store.lookup("key", "fp")).byKey.key, "key");
});
