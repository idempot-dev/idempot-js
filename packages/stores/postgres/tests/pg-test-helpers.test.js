import { test } from "tap";
import { SQL, createFakePgPool } from "./pg-test-helpers.js";

test("createFakePgPool - query returns empty result for CREATE statements", async (t) => {
  const pool = createFakePgPool();
  const result = await pool.query("DO 'BEGIN CREATE TABLE test (id INT); END'");
  t.same(result, { rows: [], rowCount: 0 }, "should return empty result");
  t.end();
});

test("createFakePgPool - INSERT creates record", async (t) => {
  const pool = createFakePgPool();
  const result = await pool.query(SQL.INSERT, [
    "test-key",
    "test-fp",
    Date.now() + 60000
  ]);
  t.equal(result.rowCount, 1, "should insert one row");
  t.end();
});

test("createFakePgPool - PURGE_LOOKUP statement finds record by key and fingerprint", async (t) => {
  const pool = createFakePgPool();
  await pool.query(SQL.INSERT, ["test-key", "test-fp", Date.now() + 60000]);

  const result = await pool.query(SQL.PURGE_LOOKUP, [
    Date.now(),
    "test-key",
    "test-fp"
  ]);
  t.equal(result.rows.length, 1, "should find one row");
  t.equal(result.rows[0].key, "test-key", "should have correct key");
  t.equal(
    result.rows[0].fingerprint,
    "test-fp",
    "should have correct fingerprint"
  );
  t.end();
});

test("createFakePgPool - PURGE_LOOKUP statement finds record by fingerprint only", async (t) => {
  const pool = createFakePgPool();
  await pool.query(SQL.INSERT, ["key-1", "shared-fp", Date.now() + 60000]);

  const result = await pool.query(SQL.PURGE_LOOKUP, [
    Date.now(),
    "other-key",
    "shared-fp"
  ]);
  t.equal(result.rows.length, 1, "should find one row");
  t.equal(
    result.rows[0].fingerprint,
    "shared-fp",
    "should have correct fingerprint"
  );
  t.equal(result.rows[0].key, "key-1", "should have correct key");
  t.end();
});

test("createFakePgPool - PURGE_LOOKUP statement purges expired records and hides them from results", async (t) => {
  const pool = createFakePgPool();
  pool.__store.set("expired-key", {
    key: "expired-key",
    fingerprint: "fp-expired",
    status: "processing",
    expires_at: Date.now() - 1000,
    response_status: null,
    response_headers: null,
    response_body: null
  });
  pool.__store.set("valid-key", {
    key: "valid-key",
    fingerprint: "fp-valid",
    status: "processing",
    expires_at: Date.now() + 60000,
    response_status: null,
    response_headers: null,
    response_body: null
  });

  const result = await pool.query(SQL.PURGE_LOOKUP, [
    Date.now(),
    "expired-key",
    "fp-expired"
  ]);
  t.equal(result.rows.length, 0, "expired record should not be returned");
  t.equal(
    pool.__store.has("expired-key"),
    false,
    "the CTE's DELETE arm should reclaim the expired record"
  );
  t.equal(pool.__store.has("valid-key"), true, "valid record should remain");
  t.end();
});

test("createFakePgPool - UPDATE returns rowCount 0 for non-existent key", async (t) => {
  const pool = createFakePgPool();
  const result = await pool.query(SQL.COMPLETE, [
    200,
    "{}",
    "ok",
    "nonexistent",
    null,
    null
  ]);
  t.equal(result.rowCount, 0, "should update 0 rows");
  t.end();
});

test("createFakePgPool - end is a sinon fake", async (t) => {
  const pool = createFakePgPool();
  t.ok(pool.end.calledOnce === false, "end should not be called initially");
  await pool.end();
  t.ok(pool.end.calledOnce, "end should be tracked by sinon");
  t.end();
});

for (const [name, sql] of [
  ["an unknown statement", "DROP TABLE nonexistent"],
  ["a changed statement", SQL.COMPLETE.replace("'complete'", "'processing'")],
  ["a different schema", SQL.PURGE_LOOKUP.replace('"public"', '"other"')],
  // PostgreSQL does not accept this space between two words.
  ["a no-break space", SQL.INSERT.replace(" ", "\xa0")],
  ["a statement after a setup command", "DO 'BEGIN NULL; END'; DROP TABLE x"]
]) {
  test(`createFakePgPool - rejects ${name}`, async (t) => {
    await t.rejects(
      createFakePgPool().query(sql, []),
      /does not know this statement/
    );
  });
}

test("createFakePgPool - accepts the schema of the store and line breaks", async (t) => {
  const sql = SQL.PURGE_LOOKUP.replaceAll('"public"', '"app"').replaceAll(
    " WHERE",
    "\n  WHERE"
  );

  t.same(await createFakePgPool("app").query(sql, [0, "key", "fp"]), {
    rows: [],
    rowCount: 0
  });
});
