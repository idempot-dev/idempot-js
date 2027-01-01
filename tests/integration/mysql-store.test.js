import { setTimeout as sleep } from "node:timers/promises";
import t from "tap";
import callbackMysql from "mysql2";
import mysql from "mysql2/promise";
import { MysqlIdempotencyStore } from "../../packages/stores/mysql/index.js";
import { generateTableName, initMysqlSchema } from "./shared/mysql-helpers.js";
import { createNodeMysqlStore, nodeMysqlOptions } from "./shared/mysql.js";

const response = {
  status: 201,
  headers: { "content-type": "text/plain" },
  body: "created"
};

const { tableName: _, ...connectionOptions } = nodeMysqlOptions();
const rootOptions = {
  ...connectionOptions,
  user: "root",
  password: "rootpass"
};

t.beforeEach(async (t) => {
  const tableName = generateTableName();
  const admin = await mysql.createConnection(rootOptions);
  const store = createNodeMysqlStore(tableName);
  t.context = { admin, store, tableName };
});

t.afterEach(async (t) => {
  const { admin, store, tableName, user } = t.context;
  await store.close();
  await admin.query(`DROP TABLE IF EXISTS \`${tableName}\``);
  await admin.query(`DROP DATABASE IF EXISTS ${tableName}_db`);
  if (user) {
    await admin.query(`DROP USER ${user}`);
  }
  await admin.end();
});

/**
 * @param {object} t
 * @param {string} options
 * @returns {Promise<string>} the name of a database that only this test uses
 */
async function createDatabase(t, options) {
  const { admin, tableName } = t.context;
  const database = `${tableName}_db`;
  await admin.query(`CREATE DATABASE ${database} ${options}`);
  return database;
}

/**
 * @param {object} t
 * @param {string} privileges
 * @param {object} [options]
 * @returns {Promise<MysqlIdempotencyStore>} a store for a user that has only
 *   these privileges on the database
 */
async function createLimitedStore(t, privileges, options) {
  const { admin, tableName } = t.context;
  const user = `u${tableName.slice(-20)}`;
  await admin.query(`CREATE USER ${user} IDENTIFIED BY 'idempot'`);
  await admin.query(`GRANT ${privileges} ON test.* TO ${user}`);
  t.context.user = user;
  return new MysqlIdempotencyStore({
    ...nodeMysqlOptions(tableName),
    ...options,
    user
  });
}

/**
 * Create the table on another connection, which takes some seconds and blocks
 * only this table.
 * @param {object} t
 * @param {number} seconds
 * @returns {Promise<{stop: () => Promise<void>}>}
 */
async function createTableSlowly(t, seconds) {
  const { admin, tableName } = t.context;
  const connection = await mysql.createConnection(connectionOptions);
  const done = connection
    .query(
      `CREATE TABLE \`${tableName}\` (
         \`key\` VARCHAR(255) PRIMARY KEY,
         fingerprint VARCHAR(255) NOT NULL,
         status VARCHAR(50) NOT NULL,
         response_status INT,
         response_headers TEXT,
         response_body TEXT,
         expires_at BIGINT NOT NULL,
         INDEX (fingerprint),
         INDEX (expires_at)
       ) SELECT 'other' AS \`key\`, 'other' AS fingerprint,
           'processing' AS status, SLEEP(${seconds}) AS response_status,
           ${Date.now() + 60000} AS expires_at`
    )
    .catch(() => {});
  await sleep(300);
  return {
    async stop() {
      await admin.query(`KILL ${connection.threadId}`).catch(() => {});
      await done;
      connection.destroy();
    }
  };
}

async function indexesOf({ admin, tableName }) {
  const [rows] = await admin.query(`SHOW INDEX FROM \`${tableName}\``);
  return rows.map(({ Key_name }) => Key_name).sort();
}

t.test("creates the missing table with its indexes", async (t) => {
  const { store, tableName } = t.context;
  const log = t.capture(console, "error");

  await store.startProcessing("key", "fp", 60000);
  await store.complete("key", response);
  const { byKey } = await store.lookup("key", "fp");

  t.same(byKey.response, response);
  t.same(await indexesOf(t.context), [
    "PRIMARY",
    "idx_expires_at",
    "idx_fingerprint"
  ]);

  const second = createNodeMysqlStore(tableName);
  await second.lookup("key", "fp");
  await second.close();
  t.same(log(), []);
});

t.test(
  "runs all statements on a table with a backtick in its name",
  async (t) => {
    const { admin } = t.context;
    const tableName = `a\`${t.context.tableName}`;
    const store = createNodeMysqlStore(tableName);
    t.teardown(() => store.close());
    const table = mysql.escapeId(tableName, true);

    try {
      await store.startProcessing("a", "fa", 1);
      await store.startProcessing("b", "fb", 1);
      await sleep(20);
      const claim = await store.startProcessing("a", "fa", 60000);
      await store.complete("a", response, { claim, ttlMs: 60000 });

      const { byKey } = await store.lookup("a", "fa");
      t.match(byKey, { status: "complete", response });
      const [rows] = await admin.query(`SELECT \`key\` FROM ${table}`);
      t.same(rows, [{ key: "a" }], "the lookup removes the expired record");
    } finally {
      await admin.query(`DROP TABLE IF EXISTS ${table}`);
    }
  }
);

t.test("creates only the table in the tableName option", async (t) => {
  const { admin, tableName } = t.context;
  const database = await createDatabase(t, "");
  const store = new MysqlIdempotencyStore({
    ...rootOptions,
    database,
    tableName
  });

  await store.lookup("key", "fp");
  await store.close();

  const [rows] = await admin.query(`SHOW TABLES FROM ${database}`);
  t.same(
    rows.map((row) => Object.values(row)),
    [[tableName]]
  );
});

t.test("instances that start together do not fail", async (t) => {
  const { tableName } = t.context;
  const log = t.capture(console, "error");
  const stores = Array.from({ length: 12 }, () =>
    createNodeMysqlStore(tableName)
  );

  const results = await Promise.allSettled(
    stores.map((store, i) => store.startProcessing(`key-${i}`, `${i}`, 60000))
  );
  await Promise.all(stores.map((store) => store.close()));

  t.same(
    results.filter(({ status }) => status === "rejected"),
    []
  );
  t.same(log(), []);
});

t.test("waits while another connection creates the table", async (t) => {
  const { store } = t.context;
  const log = t.capture(console, "error");
  const other = await createTableSlowly(t, 3);

  try {
    await store.startProcessing("key", "fp", 60000);
    t.ok((await store.lookup("other", "x")).byKey, "uses the other table");
    t.same(log(), []);
  } finally {
    await other.stop();
  }
});

t.test("a blocked setup leaves no statement on the server", async (t) => {
  const { admin, tableName } = t.context;
  t.capture(console, "error");
  const other = await createTableSlowly(t, 30);
  const stores = Array.from({ length: 3 }, () =>
    createNodeMysqlStore(tableName)
  );

  try {
    const results = await Promise.allSettled(
      stores.map((store) => store.lookup("key", "fp"))
    );
    for (const { reason } of results) {
      t.match(reason, {
        message: /did not finish/,
        cause: { code: "ER_LOCK_WAIT_TIMEOUT" }
      });
    }

    await sleep(2000);
    const [waiting] = await admin.query(
      "SELECT info FROM information_schema.processlist WHERE state LIKE 'Waiting for%lock' AND info LIKE ?",
      [`%${tableName}%`]
    );
    t.same(waiting, []);
  } finally {
    await other.stop();
    await Promise.all(stores.map((store) => store.close()));
  }
});

t.test("a user with only data privileges can use the table", async (t) => {
  const { store } = t.context;
  await store.lookup("key", "fp");
  const limited = await createLimitedStore(t, "SELECT, INSERT, UPDATE, DELETE");

  await limited.startProcessing("key", "fp", 60000);
  await limited.complete("key", response);
  t.same((await limited.lookup("key", "fp")).byKey.response, response);
  await limited.close();
});

t.test("reports a missing CREATE privilege", async (t) => {
  const log = t.capture(console, "error");
  const limited = await createLimitedStore(t, "SELECT, INSERT, UPDATE, DELETE");
  const denied = { code: "ER_TABLEACCESS_DENIED_ERROR" };

  await t.rejects(limited.lookup("key", "fp"), denied);
  await t.rejects(limited.lookup("key", "fp"), denied);
  await limited.close();

  const entries = log();
  t.equal(entries.length, 1);
  t.match(entries[0].args[1], denied);
});

t.test("the setup does not change the lock limit of the pool", async (t) => {
  const { admin, tableName } = t.context;
  t.capture(console, "error");
  const [[expected]] = await admin.query(
    "SELECT @@GLOBAL.lock_wait_timeout AS seconds"
  );
  const limitOf = async (store) => {
    const [[row]] = await store.pool.query(
      "SELECT @@SESSION.lock_wait_timeout AS seconds"
    );
    return row;
  };

  const denied = await createLimitedStore(t, "SELECT", { connectionLimit: 1 });
  await t.rejects(denied.lookup("key", "fp"));
  t.same(await limitOf(denied), expected, "after a failed setup");
  await denied.close();

  const store = new MysqlIdempotencyStore({
    ...nodeMysqlOptions(tableName),
    connectionLimit: 1
  });
  await store.lookup("key", "fp");
  t.same(await limitOf(store), expected, "after a setup");
  await store.close();
});

t.test("does not change a table from an earlier version", async (t) => {
  const { admin, store, tableName } = t.context;
  await initMysqlSchema(tableName);
  const definition = async () => {
    const [[row]] = await admin.query(`SHOW CREATE TABLE \`${tableName}\``);
    return row["Create Table"];
  };
  const before = await definition();

  await store.startProcessing("key", "fp", 60000);
  await store.complete("key", response);

  t.same((await store.lookup("key", "fp")).byKey.response, response);
  t.equal(await definition(), before);
});

t.test("reports missing indexes and does not create them", async (t) => {
  const { admin, store, tableName } = t.context;
  const log = t.capture(console, "error");
  await initMysqlSchema(tableName);
  // The second column of an index does not help the queries of the store.
  await admin.query(
    `ALTER TABLE \`${tableName}\`
       DROP INDEX idx_fingerprint,
       DROP INDEX idx_expires_at,
       ADD INDEX idx_status (status, expires_at)`
  );

  await store.startProcessing("key", "fp", 60000);

  const entries = log();
  t.equal(entries.length, 1);
  t.match(entries[0].args[0], /no index on: fingerprint, expires_at$/);
  t.same(await indexesOf(t.context), ["PRIMARY", "idx_status", "idx_status"]);
});

t.test("accepts a pool with callbacks", async (t) => {
  const { tableName } = t.context;
  const store = new MysqlIdempotencyStore({
    pool: callbackMysql.createPool(connectionOptions),
    tableName
  });
  t.teardown(() => store.close());

  const claim = await store.startProcessing("key", "fp", 60000);
  await store.complete("key", response, { claim, ttlMs: 60000 });

  t.same((await store.lookup("key", "fp")).byKey?.response, response);
});

t.test("accepts indexes with other names", async (t) => {
  const { admin, store, tableName } = t.context;
  const log = t.capture(console, "error");
  await initMysqlSchema(tableName);
  await admin.query(
    `ALTER TABLE \`${tableName}\` RENAME INDEX idx_fingerprint TO other_name`
  );

  await store.lookup("key", "fp");

  t.same(log(), []);
  t.same(await indexesOf(t.context), [
    "PRIMARY",
    "idx_expires_at",
    "other_name"
  ]);
});

t.test("saves all Unicode text in a latin1 database", async (t) => {
  const { tableName } = t.context;
  const database = await createDatabase(t, "CHARACTER SET latin1");
  const store = new MysqlIdempotencyStore({
    ...rootOptions,
    database,
    tableName
  });
  const text = "😀 日本";
  const emoji = { status: 200, headers: { "x-name": text }, body: text };

  await store.startProcessing("key", "fp", 60000);
  await store.complete("key", emoji);
  t.same((await store.lookup("key", "fp")).byKey.response, emoji);
  await store.close();
});

t.test("reads the headers from a JSON column", async (t) => {
  const { admin, store, tableName } = t.context;
  await initMysqlSchema(tableName);
  await admin.query(
    `ALTER TABLE \`${tableName}\` MODIFY response_headers JSON`
  );

  await store.startProcessing("key", "fp", 60000);
  await store.complete("key", response);

  t.same((await store.lookup("key", "fp")).byKey.response, response);
});

t.test("saves a response larger than 64 KB", async (t) => {
  const { store } = t.context;
  const body = "x".repeat(70000);

  await store.startProcessing("key", "fp", 60000);
  await store.complete("key", { ...response, body });

  t.equal((await store.lookup("key", "fp")).byKey.response.body, body);
});

t.test("keys that differ only in case are different keys", async (t) => {
  const { store } = t.context;

  await store.startProcessing("CaseKey-1", "fp-1", 60000);
  t.same(await store.lookup("casekey-1", "fp-2"), {
    byKey: null,
    byFingerprint: null
  });
  await store.startProcessing("casekey-1", "fp-2", 60000);

  t.equal((await store.lookup("CaseKey-1", "x")).byKey.fingerprint, "fp-1");
  t.equal((await store.lookup("casekey-1", "x")).byKey.fingerprint, "fp-2");
});

t.test(
  "a response is saved when MySQL ends its update because of a deadlock",
  async (t) => {
    const { store, tableName } = t.context;
    const claim = await store.startProcessing("a", "fa", 60000, {
      lockTtlMs: 30000
    });
    const { pool } = store;
    const connection = await pool.getConnection();
    t.teardown(() => connection.release());

    // The purge of an earlier version locks the index entry of the record and
    // waits for its row. The update has the row, and needs the index entry for
    // the new expiry time.
    await connection.beginTransaction();
    await connection.query(
      `SELECT * FROM \`${tableName}\` WHERE \`key\` = 'a' FOR UPDATE`
    );
    const purge = pool.query(
      `DELETE FROM \`${tableName}\` WHERE expires_at <= ? LIMIT 10`,
      [Date.now()]
    );
    await sleep(200);
    const errors = [];
    store.pool = {
      query: (...args) =>
        connection.query(...args).catch((error) => {
          errors.push(error.code);
          throw error;
        })
    };
    try {
      await store.complete("a", response, { claim, ttlMs: 60000 });
    } finally {
      store.pool = pool;
      await connection.commit();
      await purge;
    }

    t.strictSame(errors, ["ER_LOCK_DEADLOCK"]);
    t.strictSame((await store.lookup("a", "fa")).byKey?.response, response);
  }
);

t.test(
  "one of two claims succeeds when MySQL ends the other because of a deadlock",
  async (t) => {
    const { store, tableName } = t.context;
    await store.lookup("a", "fa");
    const { pool } = store;
    const connection = await pool.getConnection();
    t.teardown(() => connection.release());

    // Both claims wait for the row of a third one. When that row disappears,
    // each claim gets a lock that the other one must wait for.
    const bothInsert = Promise.withResolvers();
    const rowExists = Promise.withResolvers();
    const errors = [];
    let inserts = 0;
    store.pool = {
      async query(sql, values) {
        if (sql.startsWith("INSERT")) {
          if (++inserts === 2) {
            bothInsert.resolve();
          }
          await rowExists.promise;
        }
        return pool.query(sql, values).catch((error) => {
          errors.push(error.code);
          throw error;
        });
      }
    };
    const claims = Promise.allSettled([
      store.startProcessing("a", "fa", 60000),
      store.startProcessing("a", "fa", 60000)
    ]);
    await bothInsert.promise;
    await connection.beginTransaction();
    await connection.query(
      `INSERT INTO \`${tableName}\` (\`key\`, fingerprint, status, expires_at) VALUES ('a', 'fa', 'processing', 1)`
    );
    rowExists.resolve();
    await sleep(200);
    await connection.rollback();
    const results = await claims;
    store.pool = pool;

    t.strictSame(errors, ["ER_LOCK_DEADLOCK", "ER_DUP_ENTRY"]);
    t.strictSame(results.map(({ status }) => status).sort(), [
      "fulfilled",
      "rejected"
    ]);
    const { reason } = results.find(({ status }) => status === "rejected");
    t.equal(reason.name, "IdempotencyKeyExistsError");
  }
);

for (const [state, lockTtlMs] of [
  ["in progress", 30000],
  ["expired", 1]
]) {
  t.test(
    `a lookup does not deadlock with the completion of a record that is ${state}`,
    async (t) => {
      const { store, tableName } = t.context;
      const claim = await store.startProcessing("a", "fa", 60000, {
        lockTtlMs
      });
      await sleep(10);
      const { pool } = store;
      const connection = await pool.getConnection();
      t.teardown(() => connection.release());

      await connection.beginTransaction();
      await connection.query(
        `SELECT * FROM \`${tableName}\` WHERE \`key\` = 'a' FOR UPDATE`
      );
      const lookup = store.lookup("b", "fb");
      await sleep(200);
      const statements = [];
      store.pool = {
        query: (...args) => {
          statements.push(args[0]);
          return connection.query(...args);
        }
      };
      try {
        await store.complete("a", response, { claim, ttlMs: 60000 });
      } finally {
        store.pool = pool;
        await connection.commit();
      }

      t.equal(statements.length, 1, "the update is not repeated");
      t.same(await lookup, { byKey: null, byFingerprint: null });
      t.strictSame((await store.lookup("a", "fa")).byKey?.response, response);
    }
  );
}

for (const others of [[], ["free"]]) {
  // MySQL has a different plan for only one record.
  t.test(
    `a purge skips a held record and removes ${others.length} others`,
    async (t) => {
      const { store, tableName } = t.context;
      for (const key of ["held", ...others]) {
        await store.startProcessing(key, `f-${key}`, 1);
      }
      await sleep(10);
      const connection = await store.pool.getConnection();
      t.teardown(() => connection.release());
      await connection.beginTransaction();
      await connection.query(
        `SELECT * FROM \`${tableName}\` WHERE \`key\` = 'held' FOR UPDATE`
      );

      const lookup = store.lookup("other", "other").then(() => "done");
      const outcome = await Promise.race([lookup, sleep(2000, "waits")]);
      await connection.commit();
      await lookup;

      t.equal(outcome, "done", "the lookup does not wait for the transaction");
      const [rows] = await store.pool.query(
        `SELECT \`key\` FROM \`${tableName}\``
      );
      t.strictSame(
        rows.map(({ key }) => key),
        ["held"]
      );
    }
  );
}

t.test("a purge uses the primary key, also in a small table", async (t) => {
  const { tableName } = t.context;
  const store = new MysqlIdempotencyStore({
    ...nodeMysqlOptions(tableName),
    // The setting belongs to a connection.
    connectionLimit: 1
  });
  t.teardown(() => store.close());
  for (let i = 0; i < 12; i++) {
    await store.startProcessing(`${i}`, `f${i}`, -1);
  }

  // MySQL then rejects a DELETE that reads the full table.
  await store.pool.query("SET sql_safe_updates = 1");

  await t.resolves(store.lookup("other", "other"));
});

t.test("parallel lookups purge different records", async (t) => {
  const { store, tableName } = t.context;
  await store.lookup("a", "fa");
  await store.pool.query(
    `INSERT INTO \`${tableName}\` (\`key\`, fingerprint, status, expires_at) VALUES ?`,
    [Array.from({ length: 100 }, (_, i) => [`${i}`, `f${i}`, "complete", i])]
  );
  const { pool } = store;
  const purged = [];
  store.pool = {
    async query(sql, values) {
      if (sql.startsWith("DELETE")) {
        purged.push(...values[0]);
        return [{}];
      }
      return pool.query(sql, values);
    }
  };
  for (let i = 0; i < 5; i++) {
    await store.lookup("a", "fa");
  }
  store.pool = pool;

  t.equal(purged.length, 50);
  t.ok(new Set(purged).size > 10);
});

t.test("a lookup does not read the full table", async (t) => {
  const { tableName } = t.context;
  const store = new MysqlIdempotencyStore({
    ...nodeMysqlOptions(tableName),
    // The counters belong to a connection.
    connectionLimit: 1
  });
  t.teardown(() => store.close());
  await store.lookup("a", "fa");
  const { pool } = store;
  const expiresAt = Date.now() + 60000;
  await pool.query(
    `INSERT INTO \`${tableName}\` (\`key\`, fingerprint, status, expires_at) VALUES ?`,
    [
      Array.from({ length: 5000 }, (_, i) => [
        `${i}`,
        `f${i}`,
        "complete",
        expiresAt
      ])
    ]
  );
  // MySQL selects the indexes from statistics, which it updates later.
  await pool.query(`ANALYZE TABLE \`${tableName}\``);
  const countReads = async () => {
    const [rows] = await pool.query("SHOW SESSION STATUS LIKE 'Handler_read%'");
    return rows.reduce((total, { Value }) => total + Number(Value), 0);
  };
  const readsOf = async (operation) => {
    const before = await countReads();
    await operation();
    return (await countReads()) - before;
  };

  // The status query itself can add to the counters.
  const overhead = await readsOf(async () => {});
  for (const [key, fingerprint] of [
    ["new", "f-new"],
    ["1", "f-new"],
    ["new", "f1"],
    ["1", "f1"]
  ]) {
    const reads = await readsOf(() => store.lookup(key, fingerprint));
    t.ok(reads - overhead < 100, `${key}, ${fingerprint}: ${reads} reads`);
  }
});

t.test("a lookup hides an expired record that the purge leaves", async (t) => {
  const { store, tableName } = t.context;
  await store.startProcessing("live", "f-live", 60000);
  await store.pool.query(
    `INSERT INTO \`${tableName}\` (\`key\`, fingerprint, status, expires_at) VALUES ('old', 'f-old', 'complete', 1)`
  );
  const { pool } = store;
  t.teardown(() => {
    store.pool = pool;
  });
  store.pool = {
    query: async (sql, values) =>
      sql.startsWith("DELETE") ? [{}] : pool.query(sql, values)
  };
  const keysOf = async (key, fingerprint) => {
    const { byKey, byFingerprint } = await store.lookup(key, fingerprint);
    return [byKey?.key, byFingerprint?.key];
  };

  t.same(await keysOf("old", "f-old"), [undefined, undefined]);
  t.same(await keysOf("old", "f-live"), [undefined, "live"]);
  t.same(await keysOf("live", "f-old"), ["live", undefined]);
});

t.test("a lookup removes 10 expired records and no other", async (t) => {
  const { store, tableName } = t.context;
  await store.startProcessing("live", "f-live", 60000);
  await store.pool.query(
    `INSERT INTO \`${tableName}\` (\`key\`, fingerprint, status, expires_at) VALUES ?`,
    [Array.from({ length: 12 }, (_, i) => [`${i}`, `f${i}`, "complete", i])]
  );
  const keys = async () => {
    const [rows] = await store.pool.query(
      `SELECT \`key\` FROM \`${tableName}\``
    );
    return rows.map(({ key }) => key);
  };

  await store.lookup("a", "fa");
  t.equal((await keys()).length, 3);
  await store.lookup("a", "fa");
  t.same(await keys(), ["live"]);
});
