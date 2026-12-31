// Runs the shared store tests on the real databases.
import t from "tap";
import { runStoreTests } from "../../packages/core/tests/store-adapter-suite.js";
import { PostgresIdempotencyStore } from "../../packages/stores/postgres/index.js";
import { createNodeMysqlStore, removeNodeMysqlStore } from "./shared/mysql.js";
import {
  createPostgresSchema,
  dropPostgresSchema
} from "./shared/postgres-helpers.js";
import { postgresOptions } from "./shared/postgres.js";
import { createRedisStore } from "./shared/redis.js";
import { generateTestId } from "./shared/shared-helpers.js";

// The tests wait for locks to end, which takes longer than the default limit.
t.setTimeout(120000);

t.test("PostgreSQL", async (t) => {
  const schema = `t${generateTestId()}`;
  await createPostgresSchema(schema);
  t.teardown(() => dropPostgresSchema(schema));
  runStoreTests({
    name: "postgres",
    test: (name, run) => t.test(name, run),
    createStore: () => new PostgresIdempotencyStore(postgresOptions(schema))
  });
});

t.test("MySQL", async (t) => {
  const tableName = `t${generateTestId()}`;
  t.teardown(() => removeNodeMysqlStore(createNodeMysqlStore(tableName)));
  runStoreTests({
    name: "mysql",
    test: (name, run) => t.test(name, run),
    createStore: () => createNodeMysqlStore(tableName)
  });
});

// The records have their own prefix and expire after one minute.
runStoreTests({
  name: "redis",
  test: t.test.bind(t),
  keepsExpired: false,
  // Redis rounds a time to live up to one second.
  expiryDelayMs: 1100,
  createStore: async () => (await createRedisStore()).store
});
