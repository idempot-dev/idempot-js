import { test } from "tap";
import { createFakePgPool } from "./pg-test-helpers.js";

// The store's lookup statement: a data-modifying CTE purges up to 10
// expired rows, then a guarded OR-SELECT returns matching rows.
const PURGE_LOOKUP_SQL = `WITH cleanup AS (
  DELETE FROM idempotency_records
  WHERE key = ANY(ARRAY(
    SELECT key FROM idempotency_records
    WHERE expires_at <= $1
    ORDER BY expires_at
    LIMIT 10
    FOR UPDATE SKIP LOCKED
  ))
  AND expires_at + 0 <= $1
)
SELECT * FROM idempotency_records
WHERE (key = $2 AND expires_at > $1)
   OR (fingerprint = $3 AND expires_at > $1)`;

test("createFakePgPool - query returns empty result for CREATE statements", async (t) => {
  const pool = createFakePgPool();
  const result = await pool.query("CREATE TABLE test (id INT)");
  t.same(result, { rows: [], rowCount: 0 }, "should return empty result");
  t.end();
});

test("createFakePgPool - INSERT creates record", async (t) => {
  const pool = createFakePgPool();
  const result = await pool.query(
    "INSERT INTO idempotency_records (key, fingerprint, expires_at) VALUES ($1, $2, $3)",
    ["test-key", "test-fp", Date.now() + 60000]
  );
  t.equal(result.rowCount, 1, "should insert one row");
  t.end();
});

test("createFakePgPool - PURGE_LOOKUP statement finds record by key and fingerprint", async (t) => {
  const pool = createFakePgPool();
  await pool.query(
    "INSERT INTO idempotency_records (key, fingerprint, expires_at) VALUES ($1, $2, $3)",
    ["test-key", "test-fp", Date.now() + 60000]
  );

  const result = await pool.query(PURGE_LOOKUP_SQL, [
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
  await pool.query(
    "INSERT INTO idempotency_records (key, fingerprint, expires_at) VALUES ($1, $2, $3)",
    ["key-1", "shared-fp", Date.now() + 60000]
  );

  const result = await pool.query(PURGE_LOOKUP_SQL, [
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

  const result = await pool.query(PURGE_LOOKUP_SQL, [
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

test("createFakePgPool - a drifted lookup statement is not emulated", async (t) => {
  const pool = createFakePgPool();
  await pool.query(
    "INSERT INTO idempotency_records (key, fingerprint, expires_at) VALUES ($1, $2, $3)",
    ["test-key", "test-fp", Date.now() + 60000]
  );

  // Drop the expiry guard from the SELECT arm: the fake must refuse to
  // emulate this shape so store tests fail loudly instead of passing on
  // drifted SQL.
  const result = await pool.query(
    "WITH cleanup AS (DELETE FROM idempotency_records) SELECT * FROM idempotency_records WHERE key = $1",
    ["test-key"]
  );
  t.same(
    result,
    { rows: [], rowCount: 0 },
    "drifted statement shape must get no emulation"
  );
  t.end();
});

test("createFakePgPool - UPDATE returns rowCount 0 for non-existent key", async (t) => {
  const pool = createFakePgPool();
  const result = await pool.query(
    "UPDATE idempotency_records SET status = 'complete' WHERE key = $1",
    ["nonexistent"]
  );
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

test("createFakePgPool - query returns empty result for unrecognized SQL", async (t) => {
  const pool = createFakePgPool();
  const result = await pool.query("DROP TABLE nonexistent");
  t.same(
    result,
    { rows: [], rowCount: 0 },
    "should return empty result for unrecognized SQL"
  );
  t.end();
});

test("createFakePgPool - SELECT without WHERE clause returns empty", async (t) => {
  const pool = createFakePgPool();
  await pool.query(
    "INSERT INTO idempotency_records (key, fingerprint, expires_at) VALUES ($1, $2, $3)",
    ["test-key", "test-fp", Date.now() + 60000]
  );

  const result = await pool.query("SELECT * FROM idempotency_records");
  t.same(
    result,
    { rows: [], rowCount: 0 },
    "should return empty result for SELECT without WHERE"
  );
  t.end();
});
