// packages/stores/sqlite/sqlite.test.js
// This file runs the shared store adapter test suite via runStoreTests()
// then adds SQLite-specific edge cases not covered by the shared tests.
// See packages/core/tests/store-adapter-suite.js for the shared tests.
import { test } from "tap";
import { runStoreTests } from "../../core/tests/store-adapter-suite.js";
import { SqliteIdempotencyStore } from "@idempot/sqlite-store";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

runStoreTests({
  name: "sqlite",
  test,
  createStore: () => new SqliteIdempotencyStore({ path: ":memory:" }),
  claims: true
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
