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

t.test(
  "creates a schema that does not exist, with quotes in its name",
  async (t) => {
    const id = generateTestId();
    const schema = `"t${id}""'"`;
    const store = new PostgresIdempotencyStore(postgresOptions(`t${id}"'`));
    t.teardown(async () => {
      await store.close();
      await dropPostgresSchema(schema);
    });

    await store.startProcessing("key", "fp", 60000);

    const { rows } = await store.pool.query(
      `SELECT key FROM ${schema}.idempotency_records`
    );
    t.same(rows, [{ key: "key" }]);
  }
);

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

t.test("a purge skips a record that a claim renews", async (t) => {
  const { schema, client, createStore } = await setupSchema(t);
  const store = createStore();
  await store.startProcessing("key", "old", -1);
  await client.query("BEGIN");
  await client.query(
    `UPDATE ${schema}.idempotency_records
     SET fingerprint = 'new', expires_at = $1 WHERE key = 'key'`,
    [Date.now() + 60000]
  );

  // Two purges that wait for the records of each other are a deadlock.
  const lookup = store.lookup("other", "other").then(() => "done");
  const outcome = await Promise.race([lookup, sleep(2000, "waits")]);
  await client.query("COMMIT");
  await lookup;

  t.equal(outcome, "done", "the lookup does not wait for the claim");
  t.equal((await store.lookup("key", "new")).byKey?.fingerprint, "new");
});

t.test("a purge removes only 10 records", async (t) => {
  const { schema, client, createStore } = await setupSchema(t);
  const store = createStore();
  await store.startProcessing("live", "live", 60000);
  // With these statistics, PostgreSQL can run a subquery again for each record.
  await client.query(`ANALYZE ${schema}.idempotency_records`);
  await client.query(
    `INSERT INTO ${schema}.idempotency_records (key, fingerprint, status, expires_at)
     SELECT 'k' || i, 'f' || i, 'complete', i FROM generate_series(1, 30) i`
  );

  await store.lookup("other", "other");

  const { rows } = await client.query(
    `SELECT key FROM ${schema}.idempotency_records`
  );
  t.equal(rows.length, 21);
});
