import { test } from "tap";
import { SQL, createFakeMysqlPool } from "./mysql-test-helpers.js";

test("createFakeMysqlPool - INSERT creates record", async (t) => {
  const pool = createFakeMysqlPool();
  const result = await pool.query(SQL.INSERT, [
    "test-key",
    "test-fp",
    Date.now() + 60000
  ]);
  t.equal(result[0].affectedRows, 1, "should insert one row");
  t.end();
});

test("createFakeMysqlPool - guarded SELECT returns rows matching key or fingerprint", async (t) => {
  const pool = createFakeMysqlPool();
  const now = Date.now();
  await pool.query(SQL.INSERT, ["test-key", "test-fp", now + 60000]);

  // key matches
  const byKey = await pool.query(SQL.LOOKUP, ["test-key", "other-fp", now]);
  t.equal(byKey[0].length, 1, "should find one row by key");
  t.equal(byKey[0][0].key, "test-key", "should have correct key");

  // fingerprint matches (different key)
  const byFingerprint = await pool.query(SQL.LOOKUP, [
    "other-key",
    "test-fp",
    now
  ]);
  t.equal(byFingerprint[0].length, 1, "should find one row by fingerprint");
  t.equal(
    byFingerprint[0][0].fingerprint,
    "test-fp",
    "should have correct fingerprint"
  );

  // same record can match both predicates
  const byBoth = await pool.query(SQL.LOOKUP, ["test-key", "test-fp", now]);
  t.equal(byBoth[0].length, 1, "should not duplicate a row matching both");
  t.end();
});

test("createFakeMysqlPool - guarded SELECT hides expired records", async (t) => {
  const pool = createFakeMysqlPool();
  const now = Date.now();
  await pool.query(SQL.INSERT, ["test-key", "test-fp", now - 1000]);

  const result = await pool.query(SQL.LOOKUP, ["test-key", "test-fp", now]);
  t.equal(result[0].length, 0, "expired record should not be returned");
  t.end();
});

test("createFakeMysqlPool - a purge reads at most 10 expired keys", async (t) => {
  const pool = createFakeMysqlPool();
  const now = Date.now();
  for (let i = 0; i < 12; i++) {
    pool.__store.set(`expired-${i}`, {
      key: `expired-${i}`,
      fingerprint: `fp-${i}`,
      status: "processing",
      expires_at: now - 1000 + i,
      response_status: null,
      response_headers: null,
      response_body: null
    });
  }

  const [expired] = await pool.query(SQL.EXPIRED_KEYS, [now]);

  t.same(
    expired,
    Array.from({ length: 10 }, (_, i) => ({ key: `expired-${i}` }))
  );
  t.end();
});

test("createFakeMysqlPool - guarded SELECT returns every row sharing the fingerprint", async (t) => {
  const pool = createFakeMysqlPool();
  const now = Date.now();
  await pool.query(SQL.INSERT, ["key-1", "shared-fp", now + 60000]);
  await pool.query(SQL.INSERT, ["key-2", "shared-fp", now + 60000]);

  const result = await pool.query(SQL.LOOKUP, ["other-key", "shared-fp", now]);
  t.equal(result[0].length, 2, "should find both rows sharing the fingerprint");
  t.equal(
    result[0][0].fingerprint,
    "shared-fp",
    "should have correct fingerprint"
  );
  t.equal(
    result[0][1].fingerprint,
    "shared-fp",
    "should have correct fingerprint"
  );
  t.end();
});

test("createFakeMysqlPool - UPDATE returns affectedRows 0 for non-existent key", async (t) => {
  const pool = createFakeMysqlPool();
  const result = await pool.query(SQL.COMPLETE, [
    200,
    "{}",
    "ok",
    null,
    "nonexistent",
    null
  ]);
  t.equal(result[0].affectedRows, 0, "should update 0 rows");
  t.end();
});

test("createFakeMysqlPool - DELETE removes expired records", async (t) => {
  const pool = createFakeMysqlPool();
  const pastExpiry = Date.now() - 1000;
  const futureExpiry = Date.now() + 60000;

  pool.__store.set("expired-key", {
    key: "expired-key",
    fingerprint: "fp-expired",
    status: "processing",
    expires_at: pastExpiry,
    response_status: null,
    response_headers: null,
    response_body: null
  });

  pool.__store.set("valid-key", {
    key: "valid-key",
    fingerprint: "fp-valid",
    status: "processing",
    expires_at: futureExpiry,
    response_status: null,
    response_headers: null,
    response_body: null
  });

  await pool.query(SQL.PURGE, [["expired-key", "valid-key"], Date.now()]);

  t.equal(
    pool.__store.has("expired-key"),
    false,
    "expired key should be deleted"
  );
  t.equal(pool.__store.has("valid-key"), true, "valid key should remain");
  t.end();
});

test("createFakeMysqlPool - end is a sinon fake", async (t) => {
  const pool = createFakeMysqlPool();
  t.ok(pool.end.calledOnce === false, "end should not be called initially");
  await pool.end();
  t.ok(pool.end.calledOnce, "end should be tracked by sinon");
  t.end();
});

for (const [name, sql] of [
  ["an unknown statement", "DROP TABLE nonexistent"],
  ["a changed statement", SQL.COMPLETE.replace("'complete'", "'processing'")],
  ["a batch with an unknown statement", `${SQL.EXPIRED_KEYS}; DROP TABLE x`],
  ["a different table", SQL.PURGE.replace("idempotency_records", "other")]
]) {
  test(`createFakeMysqlPool - rejects ${name}`, async (t) => {
    await t.rejects(
      createFakeMysqlPool().query(sql, []),
      /does not know this statement/
    );
  });
}

test("createFakeMysqlPool - accepts the table of the store", async (t) => {
  const sql = SQL.LOOKUP.replace("idempotency_records", "records");
  const pool = createFakeMysqlPool("records");

  t.same(await pool.query(sql, ["key", "fp", 0]), [[], []]);
});
