import t from "tap";
import mysql from "mysql2/promise";
import { IdempotencyKeyExistsError } from "@idempot/core";
import { generateTableName, initMysqlSchema } from "./shared/mysql-helpers.js";
import { createNodeMysqlStore, nodeMysqlOptions } from "./shared/mysql.js";

const response = {
  status: 201,
  headers: { "content-type": "text/plain" },
  body: "created"
};

t.beforeEach(async (t) => {
  const tableName = generateTableName();
  const { tableName: _, ...connectionOptions } = nodeMysqlOptions();
  const admin = await mysql.createConnection(connectionOptions);
  const store = createNodeMysqlStore(tableName);
  t.context = { admin, store, tableName };
});

t.afterEach(async (t) => {
  const { admin, store, tableName } = t.context;
  await store.close();
  await admin.query(`DROP TABLE IF EXISTS \`${tableName}\``);
  await admin.end();
});

t.test("operations fail when the table does not exist", async (t) => {
  const { store } = t.context;
  const missing = { code: "ER_NO_SUCH_TABLE" };

  await t.rejects(store.lookup("key", "fp"), missing);
  await t.rejects(store.startProcessing("key", "fp", 60000), missing);
  await t.rejects(store.complete("key", response), missing);
});

t.test("saves and returns a response", async (t) => {
  const { store, tableName } = t.context;
  await initMysqlSchema(tableName);

  await store.startProcessing("key", "fp", 60000);
  await store.complete("key", response);

  const { byKey } = await store.lookup("key", "fp");
  t.same(byKey.response, response);
});

t.test("lookup fails on a JSON column for the headers", async (t) => {
  const { admin, store, tableName } = t.context;
  await initMysqlSchema(tableName);
  await admin.query(
    `ALTER TABLE \`${tableName}\` MODIFY response_headers JSON`
  );

  await store.startProcessing("key", "fp", 60000);
  await store.complete("key", response);

  await t.rejects(store.lookup("key", "fp"), SyntaxError);
});

t.test("a response larger than 64 KB cannot be saved", async (t) => {
  const { store, tableName } = t.context;
  await initMysqlSchema(tableName);

  await store.startProcessing("key", "fp", 60000);
  await t.rejects(
    store.complete("key", { ...response, body: "x".repeat(70000) }),
    { code: "ER_DATA_TOO_LONG" }
  );
});

t.test("keys that differ only in case are the same key", async (t) => {
  const { store, tableName } = t.context;
  await initMysqlSchema(tableName);

  await store.startProcessing("CaseKey-1", "fp-1", 60000);
  await t.rejects(
    store.startProcessing("casekey-1", "fp-2", 60000),
    IdempotencyKeyExistsError
  );
});
