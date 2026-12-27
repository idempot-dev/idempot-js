import { setTimeout as sleep } from "node:timers/promises";
import { createRequire } from "node:module";
import t from "tap";
import { PostgresIdempotencyStore } from "../../packages/stores/postgres/index.js";
import {
  createPostgresSchema,
  dropPostgresSchema
} from "./shared/postgres-helpers.js";
import { postgresOptions } from "./shared/postgres.js";
import { generateTestId } from "./shared/shared-helpers.js";

const { Client } = createRequire(import.meta.url)("pg");

t.test("waits while another connection creates the table", async (t) => {
  const logged = t.capture(console, "error");
  const schema = `t${generateTestId()}`;
  await createPostgresSchema(schema);
  const { schema: _, ...connection } = postgresOptions(schema);
  const other = new Client(connection);
  await other.connect();
  await other.query("BEGIN");
  await other.query(
    `CREATE TABLE ${schema}.idempotency_records (
       key TEXT PRIMARY KEY, fingerprint TEXT, status TEXT,
       response_status INTEGER, response_headers TEXT, response_body TEXT,
       expires_at BIGINT
     )`
  );

  // The constructor starts the setup.
  const store = new PostgresIdempotencyStore(postgresOptions(schema));
  t.teardown(async () => {
    await other.end();
    await store.close();
    await dropPostgresSchema(schema);
  });
  const lookup = store.lookup("key", "fp");
  lookup.catch(() => {});
  await sleep(1000);
  await other.query("COMMIT");

  t.equal((await lookup).byKey, null);
  t.equal(logged().length, 0);
});

for (const type of ["JSON", "JSONB"]) {
  t.test(`reads the headers from a ${type} column`, async (t) => {
    const schema = `t${generateTestId()}`;
    await createPostgresSchema(schema);
    const { schema: _, ...connection } = postgresOptions(schema);
    const client = new Client(connection);
    await client.connect();
    await client.query(
      `CREATE TABLE ${schema}.idempotency_records (
         key TEXT PRIMARY KEY, fingerprint TEXT, status TEXT,
         response_status INTEGER, response_headers ${type}, response_body TEXT,
         expires_at BIGINT
       )`
    );
    await client.end();
    const store = new PostgresIdempotencyStore(postgresOptions(schema));
    t.teardown(async () => {
      await store.close();
      await dropPostgresSchema(schema);
    });
    await store.startProcessing("key", "fp", 60000);
    await store.complete("key", {
      status: 200,
      headers: { "content-type": "text/plain" },
      body: "ok"
    });

    const { byKey } = await store.lookup("key", "fp");
    t.same(byKey.response.headers, { "content-type": "text/plain" });
  });
}

const insertUnknownStatus = (schema) =>
  `INSERT INTO ${schema}.idempotency_records (key, fingerprint, status, expires_at)
   VALUES ('other', 'other', 'unknown', 0)`;

/**
 * A new schema with a client and a function that creates a store.
 * @param {object} t
 */
async function setupSchema(t) {
  const schema = `t${generateTestId()}`;
  await createPostgresSchema(schema);
  const { schema: _, ...connection } = postgresOptions(schema);
  const client = new Client(connection);
  await client.connect();
  let store;
  t.teardown(async () => {
    await store?.close();
    await client.end();
    await dropPostgresSchema(schema);
  });
  const createStore = () =>
    (store = new PostgresIdempotencyStore(postgresOptions(schema)));
  return { schema, client, createStore };
}

t.test("a new table rejects an unknown status", async (t) => {
  const { schema, client, createStore } = await setupSchema(t);
  await createStore().lookup("key", "fp");

  await t.rejects(client.query(insertUnknownStatus(schema)), {
    code: "23514"
  });
});

t.test("adds no status constraint to an existing table", async (t) => {
  const { schema, client, createStore } = await setupSchema(t);
  await client.query(
    `CREATE TABLE ${schema}.idempotency_records (
       key TEXT PRIMARY KEY, fingerprint TEXT, status TEXT,
       response_status INTEGER, response_headers TEXT, response_body TEXT,
       expires_at BIGINT
     )`
  );

  const store = createStore();
  await store.startProcessing("key", "fp", 60000);
  await store.complete("key", { status: 200, headers: {}, body: "ok" });

  t.equal((await store.lookup("key", "fp")).byKey.status, "complete");
  await t.resolves(client.query(insertUnknownStatus(schema)));
});

t.test("a purge keeps a record that a claim renews", async (t) => {
  const { schema, client, createStore } = await setupSchema(t);
  const store = createStore();
  await store.startProcessing("key", "old", -1);
  await client.query("BEGIN");
  await client.query(
    `UPDATE ${schema}.idempotency_records
     SET fingerprint = 'new', expires_at = $1 WHERE key = 'key'`,
    [Date.now() + 60000]
  );

  const lookup = store.lookup("other", "other");
  // Wait until the DELETE waits for the row, and not for the lock of an index.
  const deadline = Date.now() + 4000;
  let blocked = false;
  while (!blocked && Date.now() < deadline) {
    await sleep(10);
    const { rows } = await store.pool.query(
      `SELECT 1 FROM pg_stat_activity
       WHERE wait_event = 'transactionid' AND query LIKE '%DELETE%${schema}%'`
    );
    blocked = rows.length > 0;
  }
  await client.query("COMMIT");
  await lookup;

  t.ok(blocked, "the purge waited for the claim");
  t.equal((await store.lookup("key", "new")).byKey?.fingerprint, "new");
});
