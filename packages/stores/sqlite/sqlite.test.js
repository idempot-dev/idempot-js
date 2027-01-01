// packages/stores/sqlite/sqlite.test.js
// This file runs the shared store adapter test suite via runStoreTests()
// then adds SQLite-specific edge cases not covered by the shared tests.
// See packages/core/tests/store-adapter-suite.js for the shared tests.
import { test } from "tap";
import { runStoreTests } from "../../core/tests/store-adapter-suite.js";
import { SqliteIdempotencyStore } from "@idempot/sqlite-store";
import Database from "better-sqlite3";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { setTimeout as setTimeoutPromise } from "node:timers/promises";
import { Worker } from "node:worker_threads";
import sinon from "sinon";

runStoreTests({
  name: "sqlite",
  test,
  createStore: () => new SqliteIdempotencyStore({ path: ":memory:" })
});

test("sqlite - does not return an expired record the purge could not reclaim", async (t) => {
  const store = new SqliteIdempotencyStore({ path: ":memory:" });

  // More expired rows than the LIMIT 10 purge can reclaim, with the target
  // expiring last so it survives; only the expiry guard can hide it, so
  // this fails if the guard is dropped.
  for (let i = 0; i < 20; i++) {
    await store.startProcessing(`backlog-${i}`, `backlog-fp-${i}`, -100000 + i);
  }
  await store.startProcessing("target-key", "target-fp", -1);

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

test("sqlite - creates store with default path when no options provided", async (t) => {
  // This file is also discovered through workspace node_modules symlinks,
  // so several copies can run concurrently and share the project cwd. Run
  // in a private cwd: the store's default path is "./idempotency.db"
  // relative to cwd, and a fixed filename in a shared cwd races between
  // workers.
  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "sqlite-default-"));
  const originalCwd = process.cwd();
  process.chdir(workdir);
  try {
    const store = new SqliteIdempotencyStore();
    t.ok(store, "store should be created with default path");
    await store.close();
    t.ok(
      fs.existsSync(path.join(workdir, "idempotency.db")),
      "default file should be created in the current working directory"
    );
  } finally {
    process.chdir(originalCwd);
    fs.rmSync(workdir, { recursive: true, force: true });
  }
  t.end();
});

test("sqlite - startProcessing propagates non-constraint driver errors", async (t) => {
  const store = new SqliteIdempotencyStore({ path: ":memory:" });

  // A NOT NULL violation (fingerprint undefined) is a SQLITE_CONSTRAINT_NOTNULL
  // error, not the PRIMARY KEY constraint; it must propagate unchanged.
  await t.rejects(
    store.startProcessing("fresh-key", undefined, 60000),
    /NOT NULL/,
    "non-key constraint errors propagate unchanged"
  );

  await store.close();
  t.end();
});

test("sqlite - a complete record without headers", async (t) => {
  const store = new SqliteIdempotencyStore({ path: ":memory:" });
  t.teardown(() => store.close());
  await store.startProcessing("key", "fp", 60000);
  store.db.exec(
    "UPDATE idempotency_records SET status = 'complete', response_status = 200"
  );

  const { byKey } = await store.lookup("key", "fp");
  t.same(byKey.response.headers, {});
});

for (const [column, columns] of [
  ["key", "key TEXT UNIQUE, fingerprint TEXT"],
  ["fingerprint", "key TEXT PRIMARY KEY, fingerprint TEXT UNIQUE"]
]) {
  test(`sqlite - a duplicate in a table with UNIQUE on ${column}`, async (t) => {
    const store = new SqliteIdempotencyStore({ path: ":memory:" });
    t.teardown(() => store.close());
    store.db.exec(`
      DROP TABLE idempotency_records;
      CREATE TABLE idempotency_records (
        ${columns}, status TEXT, response_status INTEGER,
        response_headers TEXT, response_body TEXT, expires_at INTEGER
      )`);
    const claim = { key: "key", fingerprint: "fp" };
    await store.startProcessing(claim.key, claim.fingerprint, 60000);

    const second = {
      key: "other",
      fingerprint: "other",
      [column]: claim[column]
    };
    await t.rejects(
      store.startProcessing(second.key, second.fingerprint, 60000),
      { name: "IdempotencyKeyExistsError" }
    );
  });
}

test("sqlite - a new table rejects an unknown status", async (t) => {
  const store = new SqliteIdempotencyStore({ path: ":memory:" });
  t.teardown(() => store.close());

  t.throws(
    () =>
      store.db.exec(
        "INSERT INTO idempotency_records (key, fingerprint, status, expires_at) VALUES ('key', 'fp', 'unknown', 0)"
      ),
    { code: "SQLITE_CONSTRAINT_CHECK" }
  );
});

/**
 * @param {object} t
 * @returns {string} the path of a file that does not exist yet
 */
function databasePath(t) {
  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "sqlite-lock-"));
  t.teardown(() => fs.rmSync(workdir, { recursive: true, force: true }));
  return path.join(workdir, "locked.db");
}

for (const [method, args] of [
  ["lookup", ["key", "fp"]],
  ["startProcessing", ["key", "fp", 60000]]
]) {
  test(`sqlite - ${method} waits at most 100 ms for a write lock`, async (t) => {
    const dbPath = databasePath(t);
    const store = new SqliteIdempotencyStore({ path: dbPath });
    const lockHolder = new Database(dbPath);
    t.teardown(async () => {
      lockHolder.close();
      await store.close();
    });
    lockHolder.exec("BEGIN IMMEDIATE");

    const start = performance.now();
    await t.rejects(store[method](...args), { code: "SQLITE_BUSY" });
    const elapsed = performance.now() - start;

    t.ok(elapsed >= 90, `waits for the lock (${elapsed} ms)`);
    t.ok(elapsed < 500, `does not use the driver default (${elapsed} ms)`);
  });
}

test("sqlite - complete saves the response after another connection releases the lock", async (t) => {
  const dbPath = databasePath(t);
  const store = new SqliteIdempotencyStore({ path: dbPath });
  const lockHolder = new Database(dbPath);
  t.teardown(async () => {
    lockHolder.close();
    await store.close();
  });
  const claim = await store.startProcessing("key", "fp", 60000);
  store.db.pragma("busy_timeout = 150");
  lockHolder.exec("BEGIN IMMEDIATE");

  const readLimit = () => store.db.pragma("busy_timeout", { simple: true });
  const prepare = store.db.prepare.bind(store.db);
  // A limit above 0 blocks the event loop during the attempt.
  const limits = [];
  sinon.replace(store.db, "prepare", (sql) => {
    const statement = prepare(sql);
    if (!sql.includes("UPDATE")) {
      return statement;
    }
    return {
      run(...values) {
        limits.push(readLimit());
        if (limits.length === 3) {
          lockHolder.exec("ROLLBACK");
        }
        return statement.run(...values);
      }
    };
  });

  const response = { status: 200, headers: {}, body: "saved" };
  await store.complete("key", response, { claim, ttlMs: 60000 });

  t.same(limits, [0, 0, 0], "no attempt blocks");
  t.equal(readLimit(), 150, "keeps the limit of the application");
  const { byKey } = await store.lookup("key", "fp");
  t.same(byKey.response, response);
});

test("sqlite - complete fails if the lock stays for 5 seconds", async (t) => {
  const dbPath = databasePath(t);
  const store = new SqliteIdempotencyStore({ path: dbPath });
  const lockHolder = new Database(dbPath);
  const clock = sinon.useFakeTimers({ toFake: ["setTimeout", "Date"] });
  t.teardown(async () => {
    clock.restore();
    lockHolder.close();
    await store.close();
  });
  lockHolder.exec("BEGIN IMMEDIATE");

  let failedAt;
  const failure = store
    .complete("key", { status: 200, headers: {}, body: "" })
    .catch((error) => {
      failedAt = Date.now();
      return error;
    });
  await clock.tickAsync(6000);

  t.match(await failure, { code: "SQLITE_BUSY" });
  t.equal(failedAt, 5000);
});

test("sqlite - close waits for a response that complete tries to save", async (t) => {
  const dbPath = databasePath(t);
  const store = new SqliteIdempotencyStore({ path: dbPath });
  const other = new Database(dbPath);
  t.teardown(() => other.close());
  const claim = await store.startProcessing("key", "fp", 60000);
  other.exec("BEGIN IMMEDIATE");

  const saved = store.complete(
    "key",
    { status: 200, headers: {}, body: "" },
    { claim, ttlMs: 60000 }
  );
  const closed = store.close();
  t.equal(store.db.open, true, "stays open during the save");
  other.exec("ROLLBACK");
  await saved;
  await closed;

  t.equal(store.db.open, false);
  t.match(other.prepare("SELECT status FROM idempotency_records").get(), {
    status: "complete"
  });
});

test("sqlite - close waits for a save that starts after the call", async (t) => {
  const dbPath = databasePath(t);
  const store = new SqliteIdempotencyStore({ path: dbPath });
  const lockHolder = new Database(dbPath);
  t.teardown(() => lockHolder.close());
  const ttlMs = 60000;
  const first = await store.startProcessing("first", "fp-1", ttlMs);
  const second = await store.startProcessing("second", "fp-2", ttlMs);
  lockHolder.exec("BEGIN IMMEDIATE");
  const response = { status: 200, headers: {}, body: "" };

  const saves = [store.complete("first", response, { claim: first, ttlMs })];
  const closed = store.close();
  await setTimeoutPromise(20);
  saves.push(store.complete("second", response, { claim: second, ttlMs }));
  lockHolder.exec("ROLLBACK");

  const results = await Promise.allSettled(saves);
  await closed;
  t.same(
    results.map(({ status }) => status),
    ["fulfilled", "fulfilled"]
  );
});

test("sqlite - close does not wait without a pending save", async (t) => {
  const store = new SqliteIdempotencyStore({ path: ":memory:" });
  await store.startProcessing("key", "fp", 60000);
  await store.complete("key", { status: 200, headers: {}, body: "" });

  const closed = store.close();
  t.equal(store.db.open, false);
  await closed;
});

test("sqlite - complete does not repeat a statement after another error", async (t) => {
  const store = new SqliteIdempotencyStore({ path: ":memory:" });
  t.teardown(() => store.close());
  store.db.exec("DROP TABLE idempotency_records");
  const prepare = sinon.spy(store.db, "prepare");

  await t.rejects(
    store.complete("key", { status: 200, headers: {}, body: "" }),
    /no such table/
  );
  t.equal(prepare.callCount, 1);
});

test("sqlite - the constructor waits longer for a write lock", async (t) => {
  const dbPath = databasePath(t);
  const locked = new Int32Array(new SharedArrayBuffer(4));
  // The constructor blocks this thread, so another thread releases the lock.
  const worker = new Worker(
    `
      const { workerData } = require("node:worker_threads");
      const Database = require(workerData.driver);
      const db = new Database(workerData.dbPath);
      db.exec("BEGIN IMMEDIATE");
      Atomics.store(workerData.locked, 0, 1);
      Atomics.notify(workerData.locked, 0);
      setTimeout(() => db.close(), 400);
    `,
    {
      eval: true,
      workerData: {
        dbPath,
        driver: createRequire(import.meta.url).resolve("better-sqlite3"),
        locked
      }
    }
  );
  const exited = new Promise((resolve, reject) => {
    worker.once("exit", resolve);
    worker.once("error", reject);
  });
  await Promise.race([Atomics.waitAsync(locked, 0, 0).value, exited]);

  const store = new SqliteIdempotencyStore({ path: dbPath });
  t.teardown(() => store.close());
  await exited;

  t.same(await store.lookup("key", "fp"), { byKey: null, byFingerprint: null });
});
