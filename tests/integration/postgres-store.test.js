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
