import { sleep } from "bun";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { serve } from "@hono/node-server";
import mysql from "mysql2/promise";
import { runStoreTests } from "../../../packages/core/tests/store-adapter-suite.js";
import { BunSqlIdempotencyStore } from "../../../packages/stores/bun-sql/index.js";
import { identifyApiRequest } from "../../../tests/integration/shared/request.js";
import {
  createApp,
  createTable,
  expectRecoveryFromStall,
  expectSavedResponse,
  generateIdempotencyKey,
  generateTestId,
  makeRequest,
  recordCreates
} from "./shared/bun-sql-integration.js";

// The dev containers publish MySQL on 3307, while CI uses the default, so the
// port comes from the same variable the tap suites read.
const MYSQL_PORT = process.env.MYSQL_PORT ?? "3306";

// Only root can create the database of a test.
const ROOT_OPTIONS = {
  host: "localhost",
  port: Number(MYSQL_PORT),
  user: "root",
  password: "rootpass",
  allowPublicKeyRetrieval: true
};

/**
 * @param {string} database
 * @returns {string}
 */
function mysqlUrl(database) {
  return `mysql://root:rootpass@localhost:${MYSQL_PORT}/${database}`;
}

describe("BunSqlIdempotencyStore with MySQL", () => {
  let server;
  let port;
  let store;
  let mysqlConnection;
  let database;

  beforeEach(async () => {
    // The name of the table is fixed, so each test has its own database.
    database = generateTestId();
    mysqlConnection = await mysql.createConnection(ROOT_OPTIONS);
    await mysqlConnection.query(`CREATE DATABASE ${database}`);
    await mysqlConnection.query(`USE ${database}`);

    // Bun >= 1.4 refuses the MySQL caching_sha2_password RSA public-key
    // handshake over insecure connections unless explicitly allowed.
    store = new BunSqlIdempotencyStore(mysqlUrl(database), {
      allowPublicKeyRetrieval: true
    });
    const app = createApp(store);

    server = serve({
      fetch: app.fetch,
      port: 0
    });

    await new Promise((resolve) => server.on("listening", resolve));
    port = server.address().port;
  });

  afterEach(async () => {
    await store.close();
    await mysqlConnection.query(`DROP DATABASE ${database}`);
    await mysqlConnection.end();
    server.close();
  });

  test("saves a response when MySQL ends its update because of a deadlock", async () => {
    const response = { status: 201, headers: {}, body: "created" };
    const claim = await store.startProcessing("a", "fa", 60000, {
      lockTtlMs: 30000
    });
    const { db } = store;
    const connection = await db.reserve();

    // The purge of an earlier version locks the index entry of the record and
    // waits for its row. The update has the row, and needs the index entry for
    // the new expiry time.
    await connection.unsafe("START TRANSACTION");
    await connection.unsafe(
      "SELECT * FROM idempotency_records WHERE `key` = 'a' FOR UPDATE"
    );
    const purge = mysqlConnection.query(
      "DELETE FROM idempotency_records WHERE expires_at <= ? LIMIT 10",
      [Date.now()]
    );
    await sleep(200);
    const errors = [];
    const { unsafe } = db;
    db.unsafe = (sql, values) => {
      if (!sql.startsWith("UPDATE")) {
        return unsafe(sql, values);
      }
      return connection.unsafe(sql, values).catch((error) => {
        errors.push(error.errno);
        throw error;
      });
    };
    try {
      await store.complete("a", response, { claim, ttlMs: 60000 });
    } finally {
      db.unsafe = unsafe;
      await connection.unsafe("COMMIT");
      connection.release();
      await purge;
    }

    expect(errors).toEqual([1213]);
    expect((await store.lookup("a", "fa")).byKey?.response).toEqual(response);
  });

  test("one of two claims succeeds when MySQL ends the other because of a deadlock", async () => {
    await store.lookup("a", "fa");

    // Both claims wait for the row of a third one. When that row disappears,
    // each claim gets a lock that the other one must wait for.
    const bothInsert = Promise.withResolvers();
    const rowExists = Promise.withResolvers();
    const errors = [];
    let inserts = 0;
    const { db } = store;
    const { unsafe } = db;
    db.unsafe = async (sql, values) => {
      if (sql.startsWith("INSERT")) {
        if (++inserts === 2) {
          bothInsert.resolve();
        }
        await rowExists.promise;
      }
      return unsafe(sql, values).catch((error) => {
        errors.push(error.errno);
        throw error;
      });
    };
    const claims = Promise.allSettled([
      store.startProcessing("a", "fa", 60000),
      store.startProcessing("a", "fa", 60000)
    ]);
    await bothInsert.promise;
    await mysqlConnection.beginTransaction();
    await mysqlConnection.query(
      "INSERT INTO idempotency_records (`key`, fingerprint, status, expires_at) VALUES ('a', 'fa', 'processing', 1)"
    );
    rowExists.resolve();
    await sleep(200);
    await mysqlConnection.rollback();
    const results = await claims;
    db.unsafe = unsafe;

    expect(errors).toEqual([1213, 1062]);
    expect(results.map(({ status }) => status).sort()).toEqual([
      "fulfilled",
      "rejected"
    ]);
    const { reason } = results.find(({ status }) => status === "rejected");
    expect(reason.name).toBe("IdempotencyKeyExistsError");
  });

  test.each([
    ["in progress", 30000],
    ["expired", 1]
  ])(
    "a lookup does not deadlock with the completion of a record that is %s",
    async (_, lockTtlMs) => {
      const response = { status: 201, headers: {}, body: "created" };
      const claim = await store.startProcessing("a", "fa", 60000, {
        lockTtlMs
      });
      await sleep(10);
      const { db } = store;
      const connection = await db.reserve();

      await connection.unsafe("START TRANSACTION");
      await connection.unsafe(
        "SELECT * FROM idempotency_records WHERE `key` = 'a' FOR UPDATE"
      );
      const lookup = store.lookup("b", "fb");
      await sleep(200);
      const statements = [];
      const { unsafe } = db;
      db.unsafe = (sql, values) => {
        statements.push(sql);
        return connection.unsafe(sql, values);
      };
      try {
        await store.complete("a", response, { claim, ttlMs: 60000 });
      } finally {
        db.unsafe = unsafe;
        await connection.unsafe("COMMIT");
        connection.release();
      }

      expect(statements).toHaveLength(1);
      expect(await lookup).toEqual({ byKey: null, byFingerprint: null });
      expect((await store.lookup("a", "fa")).byKey?.response).toEqual(response);
    }
  );

  // MySQL has a different plan for only one record.
  test.each([
    [0, []],
    [1, ["free"]]
  ])("a purge skips a held record and removes %d others", async (_, others) => {
    for (const key of ["held", ...others]) {
      await store.startProcessing(key, `f-${key}`, 1);
    }
    await sleep(10);
    await mysqlConnection.beginTransaction();
    await mysqlConnection.query(
      "SELECT * FROM idempotency_records WHERE `key` = 'held' FOR UPDATE"
    );

    const lookup = store.lookup("other", "other").then(() => "done");
    const outcome = await Promise.race([
      lookup,
      sleep(2000).then(() => "waits")
    ]);
    await mysqlConnection.commit();
    await lookup;

    expect(outcome).toBe("done");
    const [rows] = await mysqlConnection.query(
      "SELECT `key` FROM idempotency_records"
    );
    expect(rows.map(({ key }) => key)).toEqual(["held"]);
  });

  test("a purge uses the primary key, also in a small table", async () => {
    const other = new BunSqlIdempotencyStore(mysqlUrl(database), {
      allowPublicKeyRetrieval: true,
      // The setting belongs to a connection.
      max: 1
    });
    try {
      for (let i = 0; i < 12; i++) {
        await other.startProcessing(`${i}`, `f${i}`, -1);
      }

      // MySQL then rejects a DELETE that reads the full table.
      await other.db.unsafe("SET sql_safe_updates = 1");

      const { byKey } = await other.lookup("other", "other");
      expect(byKey).toBeNull();
    } finally {
      await other.close();
    }
  });

  test("parallel lookups purge different records", async () => {
    await store.lookup("a", "fa");
    await mysqlConnection.query(
      "INSERT INTO idempotency_records (`key`, fingerprint, status, expires_at) VALUES ?",
      [Array.from({ length: 100 }, (_, i) => [`${i}`, `f${i}`, "complete", i])]
    );
    const { db } = store;
    const { unsafe } = db;
    const purged = [];
    db.unsafe = async (sql, values) => {
      if (sql.startsWith("DELETE")) {
        purged.push(...values.slice(0, -1));
        return [];
      }
      return unsafe(sql, values);
    };
    for (let i = 0; i < 5; i++) {
      await store.lookup("a", "fa");
    }
    db.unsafe = unsafe;

    expect(purged).toHaveLength(50);
    expect(new Set(purged).size).toBeGreaterThan(10);
  });

  test("a lookup removes 10 expired records and no other", async () => {
    await store.startProcessing("live", "f-live", 60000);
    await mysqlConnection.query(
      "INSERT INTO idempotency_records (`key`, fingerprint, status, expires_at) VALUES ?",
      [Array.from({ length: 12 }, (_, i) => [`${i}`, `f${i}`, "complete", i])]
    );
    const keys = async () => {
      const [rows] = await mysqlConnection.query(
        "SELECT `key` FROM idempotency_records"
      );
      return rows.map(({ key }) => key);
    };

    await store.lookup("a", "fa");
    expect(await keys()).toHaveLength(3);
    await store.lookup("a", "fa");
    expect(await keys()).toEqual(["live"]);
  });

  runStoreTests({
    name: "bun-sql mysql",
    test,
    createStore: () =>
      new BunSqlIdempotencyStore(mysqlUrl(database), {
        allowPublicKeyRetrieval: true
      })
  });

  test("first request creates record", async () => {
    await createTable(store);
    const key = generateIdempotencyKey();

    const { recordKey } = await identifyApiRequest({
      idempotencyKey: key,
      body: { foo: "bar" }
    });
    const response = await makeRequest(port, {
      idempotencyKey: key,
      body: { foo: "bar" }
    });

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ success: true, body: { foo: "bar" } });

    const [rows] = await mysqlConnection.query(
      "SELECT * FROM idempotency_records WHERE `key` = ?",
      [recordKey]
    );

    expect(rows.length).toBe(1);
    expect(rows[0].key).toBe(recordKey);
    expect(rows[0].status).toBe("complete");
  });

  test("duplicate request returns cached response", async () => {
    await createTable(store);
    const key = generateIdempotencyKey();

    const response1 = await makeRequest(port, {
      idempotencyKey: key,
      body: { foo: "bar" }
    });

    const response2 = await makeRequest(port, {
      idempotencyKey: key,
      body: { foo: "bar" }
    });

    expect(response1.status).toBe(200);
    expect(response2.status).toBe(200);
    expect(response2.headers["x-idempotent-replayed"]).toBe("true");
  });

  test("lookup hides an expired record the purge could not reclaim", async () => {
    // More expired rows than the LIMIT 10 purge can reclaim, so an expired
    // record can survive the purge; the expiry guard must still hide it by
    // key and by fingerprint on the MySQL backend.
    for (let i = 0; i < 20; i++) {
      await store.startProcessing(
        `backlog-${i}`,
        `backlog-fp-${i}`,
        -100000 + i
      );
    }
    await store.startProcessing("target-key", "target-fp", -1);

    const byKey = await store.lookup("target-key", "other-fp");
    expect(byKey.byKey).toBeNull();

    const byFingerprint = await store.lookup("other-key", "target-fp");
    expect(byFingerprint.byFingerprint).toBeNull();
  });

  test("conflict with same fingerprint different key", async () => {
    await createTable(store);
    const key1 = generateIdempotencyKey();
    const key2 = generateIdempotencyKey();

    const response1 = await makeRequest(port, {
      idempotencyKey: key1,
      body: { foo: "bar" }
    });
    // The middleware awaits store.complete() before responding, so the
    // conflict row is committed by the time response1 arrives. Asserting
    // response1 here keeps a transient first-request failure (which would
    // otherwise surface as a confusing "expected 409, got 200" below)
    // diagnosable.
    expect(response1.status).toBe(200);

    const response2 = await makeRequest(port, {
      idempotencyKey: key2,
      body: { foo: "bar" }
    });

    expect(response2.status).toBe(409);
  });

  test("recovers from a stalled setup", async () => {
    await expectRecoveryFromStall(
      (port) =>
        new BunSqlIdempotencyStore(
          mysqlUrl(database).replace(MYSQL_PORT, port),
          {
            allowPublicKeyRetrieval: true,
            max: 1
          }
        ),
      MYSQL_PORT,
      "SHOW INDEX"
    );
  }, 15000);

  describe("schema setup", () => {
    let log;

    beforeEach(() => {
      log = spyOn(console, "error").mockImplementation(() => {});
    });

    afterEach(() => log.mockRestore());

    function createStore(options) {
      return new BunSqlIdempotencyStore(mysqlUrl(database), {
        allowPublicKeyRetrieval: true,
        ...options
      });
    }

    async function indexNames() {
      const [rows] = await mysqlConnection.query(
        "SHOW INDEX FROM idempotency_records"
      );
      return rows.map(({ Key_name }) => Key_name).sort();
    }

    /**
     * Create the table on another connection, which takes some seconds and
     * blocks only this table.
     * @param {number} seconds
     * @returns {Promise<{stop: () => Promise<void>}>}
     */
    async function createTableSlowly(seconds) {
      const connection = await mysql.createConnection({
        ...ROOT_OPTIONS,
        database
      });
      const done = connection
        .query(
          `CREATE TABLE idempotency_records (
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
          await mysqlConnection.query(`KILL ${connection.threadId}`);
          await done;
          connection.destroy();
        }
      };
    }

    test("creates the missing table with its indexes", async () => {
      await store.lookup("key", "fp");
      const second = createStore();
      await second.lookup("key", "fp");
      await second.close();

      expect(await indexNames()).toEqual([
        "PRIMARY",
        "idx_expires_at",
        "idx_fingerprint"
      ]);
      expect(log).not.toHaveBeenCalled();
    });

    test("instances that start together do not fail", async () => {
      const instances = Array.from({ length: 12 }, () =>
        createStore({ max: 2 })
      );

      const results = await Promise.allSettled(
        instances.map((instance) => instance.lookup("key", "fp"))
      );
      await Promise.all(instances.map((instance) => instance.close()));

      expect(results.filter(({ status }) => status === "rejected")).toEqual([]);
      expect(log).not.toHaveBeenCalled();
    });

    test("waits while another connection creates the table", async () => {
      const other = await createTableSlowly(3);
      try {
        const { byKey } = await store.lookup("other", "fp");
        expect(byKey.key).toBe("other");
        expect(log).not.toHaveBeenCalled();
      } finally {
        await other.stop();
      }
    }, 10000);

    test("a blocked setup leaves no statement on the server", async () => {
      const other = await createTableSlowly(30);
      const instances = Array.from({ length: 3 }, () => createStore());
      try {
        const results = await Promise.allSettled(
          instances.map((instance) => instance.lookup("key", "fp"))
        );
        for (const { reason } of results) {
          expect(reason.message).toContain("did not finish");
          expect(reason.cause.errno).toBe(1205);
        }

        await sleep(2000);
        const [waiting] = await mysqlConnection.query(
          "SELECT info FROM information_schema.processlist WHERE state LIKE 'Waiting for%lock' AND db = ?",
          [database]
        );
        expect(waiting).toEqual([]);
      } finally {
        await other.stop();
        await Promise.all(instances.map((instance) => instance.close()));
      }
    }, 15000);

    test("the setup does not change the lock limit of the pool", async () => {
      const instance = createStore({ max: 1 });
      await instance.lookup("key", "fp");
      const [row] = await instance.db.unsafe(
        "SELECT @@SESSION.lock_wait_timeout = @@GLOBAL.lock_wait_timeout AS same"
      );
      await instance.close();

      expect(Number(row.same)).toBe(1);
    });

    test("reports missing indexes and does not change the table", async () => {
      await store.lookup("key", "fp");
      // The second column of an index does not help the queries of the store.
      await mysqlConnection.query(
        `ALTER TABLE idempotency_records
           DROP INDEX idx_fingerprint,
           DROP INDEX idx_expires_at,
           ADD INDEX idx_status (status, expires_at),
           MODIFY response_body TEXT`
      );
      const definition = async () => {
        const [[row]] = await mysqlConnection.query(
          "SHOW CREATE TABLE idempotency_records"
        );
        return row["Create Table"];
      };
      const before = await definition();

      const instance = createStore();
      await instance.lookup("key", "fp");
      await instance.close();

      expect(log.mock.calls).toEqual([
        [expect.stringMatching(/no index on: fingerprint, expires_at$/)]
      ]);
      expect(await definition()).toBe(before);
    });

    test("accepts indexes with other names", async () => {
      await store.lookup("key", "fp");
      await mysqlConnection.query(
        "ALTER TABLE idempotency_records RENAME INDEX idx_fingerprint TO other_name"
      );

      const instance = createStore();
      await instance.lookup("key", "fp");
      await instance.close();

      expect(await indexNames()).toEqual([
        "PRIMARY",
        "idx_expires_at",
        "other_name"
      ]);
      expect(log).not.toHaveBeenCalled();
    });

    test("saves all Unicode text in a latin1 database", async () => {
      const admin = await mysql.createConnection(ROOT_OPTIONS);
      const database = generateTestId();
      await admin.query(`CREATE DATABASE ${database} CHARACTER SET latin1`);
      const instance = new BunSqlIdempotencyStore(mysqlUrl(database), {
        allowPublicKeyRetrieval: true
      });
      const text = "😀 日本";
      const response = { status: 200, headers: { "x-name": text }, body: text };

      try {
        await instance.startProcessing("key", "fp", 60000);
        await instance.complete("key", response);
        const { byKey } = await instance.lookup("key", "fp");
        expect(byKey.response).toEqual(response);
      } finally {
        await instance.close();
        await admin.query(`DROP DATABASE ${database}`);
        await admin.end();
      }
    });
  });

  test("saves a response larger than 64 KB", async () => {
    const body = "x".repeat(70000);
    await store.startProcessing("key", "fp", 60000);
    await store.complete("key", { status: 200, headers: {}, body });

    const { byKey } = await store.lookup("key", "fp");
    expect(byKey.response.body).toBe(body);
  });

  test("keys that differ only in case are different keys", async () => {
    await store.startProcessing("CaseKey-1", "fp-1", 60000);

    expect((await store.lookup("casekey-1", "fp-2")).byKey).toBeNull();
    await store.startProcessing("casekey-1", "fp-2", 60000);

    const { byKey } = await store.lookup("CaseKey-1", "x");
    expect(byKey.fingerprint).toBe("fp-1");
  });

  test("reads the headers from a JSON column", async () => {
    await store.lookup("key", "fp");
    await mysqlConnection.query(
      "ALTER TABLE idempotency_records MODIFY response_headers JSON"
    );
    await store.startProcessing("key", "fp", 60000);
    await store.complete("key", {
      status: 200,
      headers: { "content-type": "text/plain" },
      body: "ok"
    });

    const { byKey } = await store.lookup("key", "fp");
    expect(byKey.response.headers).toEqual({ "content-type": "text/plain" });
  });

  test("a user with only data privileges can use an existing table", async () => {
    // Create the table and the indexes.
    await store.lookup("key", "fp");
    const user = generateTestId();
    const admin = await mysql.createConnection({ ...ROOT_OPTIONS, database });
    await admin.query(`CREATE USER ${user} IDENTIFIED BY 'idempot'`);
    await admin.query(
      `GRANT SELECT, INSERT, UPDATE, DELETE ON idempotency_records TO ${user}`
    );
    const limited = new BunSqlIdempotencyStore(
      mysqlUrl(database).replace("root:rootpass", `${user}:idempot`),
      { allowPublicKeyRetrieval: true }
    );

    const creates = recordCreates(limited);
    try {
      await limited.startProcessing("limited", "limited", 60000);
      const { byKey } = await limited.lookup("limited", "limited");
      expect(byKey.status).toBe("processing");
      expect(creates).toEqual([]);

      await admin.query("DROP TABLE idempotency_records");
      const log = spyOn(console, "error").mockImplementation(() => {});
      const denied = new BunSqlIdempotencyStore(
        mysqlUrl(database).replace("root:rootpass", `${user}:idempot`),
        { allowPublicKeyRetrieval: true }
      );
      const lookup = denied.lookup("key", "fp");
      await expect(lookup).rejects.toThrow("CREATE command denied");
      expect(log).toHaveBeenCalledTimes(1);
      log.mockRestore();
      await denied.close();
    } finally {
      await limited.close();
      await admin.query(`DROP USER ${user}`);
      await admin.end();
    }
  });
});

describe("BunSqlIdempotencyStore with the name of another database type", () => {
  test("uses a MySQL database with postgres in its name", async () => {
    const database = `postgres_${generateTestId()}`;
    const admin = await mysql.createConnection(ROOT_OPTIONS);
    await admin.query(`CREATE DATABASE ${database}`);
    const store = new BunSqlIdempotencyStore(mysqlUrl(database), {
      allowPublicKeyRetrieval: true
    });

    try {
      await expectSavedResponse(store);
    } finally {
      await store.close();
      await admin.query(`DROP DATABASE ${database}`);
      await admin.end();
    }
  });
});
