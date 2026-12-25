import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sleep } from "bun";
import { Database } from "bun:sqlite";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  jest,
  spyOn,
  test
} from "bun:test";
import { runStoreTests } from "../../../packages/core/tests/store-adapter-suite.js";
import { BunSqlIdempotencyStore } from "../../../packages/stores/bun-sql/index.js";

const POSTGRES_URL = "postgres://user:pass@localhost:5432/test";
const INDEXES = [{ name: "idx_fingerprint" }, { name: "idx_expires_at" }];

/**
 * Replace the pool and the setup connections of a store.
 * @param {BunSqlIdempotencyStore} store
 * @param {(sql: string) => Promise<any>} unsafe
 * @returns {{opened: number, closed: number}} the setup connections
 */
function replaceConnections(store, unsafe) {
  const setup = { opened: 0, closed: 0 };
  store.db = Object.assign(async (strings) => unsafe(strings.join("?")), {
    unsafe,
    close: async () => {}
  });
  store.openSetupConnection = () => ({
    async reserve() {
      setup.opened++;
      return {
        unsafe,
        async close() {
          setup.closed++;
        }
      };
    },
    close: async () => {}
  });
  return setup;
}

/**
 * An error with a field that a database client could add.
 * @param {string} message
 * @returns {Error}
 */
function errorWithSecret(message) {
  return Object.assign(new Error(message), {
    code: "XX000",
    client: { password: "secret" }
  });
}

runStoreTests({
  name: "bun-sql sqlite",
  test,
  createStore: () => new BunSqlIdempotencyStore("sqlite://:memory:")
});

describe("BunSqlIdempotencyStore", () => {
  let store;

  beforeEach(() => {
    store = new BunSqlIdempotencyStore("sqlite://:memory:");
  });

  describe("initialization", () => {
    test("creates store with default path", async () => {
      const defaultStore = new BunSqlIdempotencyStore();
      expect(defaultStore).toBeDefined();
      await defaultStore.close();
    });

    test("creates store with custom connection string", async () => {
      const customStore = new BunSqlIdempotencyStore(":memory:");
      expect(customStore).toBeDefined();
      await customStore.close();
    });

    test("creates store with memory database", () => {
      expect(store).toBeDefined();
    });
  });

  describe("database type", () => {
    test.each([
      ["postgres://u:p@h/app", ["PostgreSQL"]],
      ["postgresql://u:p@h/app", ["PostgreSQL"]],
      ["mysql://u:p@h/app", ["MySQL"]],
      ["mysql2://u:p@h/app", ["MySQL"]],
      ["mariadb://u:p@h/app", ["MySQL"]],
      ["MYSQL://u:p@h/app", ["MySQL"]],
      [" mysql://u:p@h/app", ["MySQL"]],
      ["mysql://u:p@h/postgres_app", ["MySQL"]],
      ["postgres://u:p@h/mysql_import", ["PostgreSQL"]],
      [undefined, ["SQLite"]],
      [":memory:", ["SQLite"]],
      ["sqlite://app.db", ["SQLite"]],
      ["file://data.db", ["SQLite"]],
      ["app.sqlite3", ["SQLite"]],
      ["./postgres-cache.db", ["SQLite"]],
      ["sqlite://postgres.db", ["SQLite"]],
      ["./data/idem", ["SQLite"]],
      ["u:p@h:5432/app", ["SQLite"]],
      ["u:p@postgres:5432/app", ["SQLite"]],
      ["user:pass@postgres:5432", ["SQLite"]],
      ["postgres:pass@host/app", ["SQLite"]],
      ["http://u:p@postgres:5432/app", ["SQLite"]],
      ["mysql:3306/app", ["SQLite"]],
      ["mysql:root@db/app", ["SQLite"]]
    ])("of %p is %p", (connectionString, types) => {
      const detected = {
        SQLite: store.isSqliteConnection(connectionString),
        MySQL: store.isMySqlConnection(connectionString),
        PostgreSQL: store.isPostgresConnection(connectionString)
      };

      expect(Object.keys(detected).filter((type) => detected[type])).toEqual(
        types
      );
    });

    /**
     * @param {string} connectionString
     * @returns {Promise<string>} the statements of the first lookup
     */
    async function lookupStatements(connectionString) {
      const instance = new BunSqlIdempotencyStore(connectionString);
      const statements = [];
      replaceConnections(instance, async (sql) => {
        statements.push(sql);
        if (sql.startsWith("SHOW INDEX")) {
          return [
            { Column_name: "fingerprint", Seq_in_index: 1 },
            { Column_name: "expires_at", Seq_in_index: 1 }
          ];
        }
        return sql.includes("pg_indexes") ? INDEXES : [];
      });
      await instance.lookup("key", "fp");
      await instance.close();
      return statements.join("\n");
    }

    test("a lookup in a MySQL database sends only MySQL statements", async () => {
      const statements = await lookupStatements("mysql://u:p@h/postgres_app");

      expect(statements).toContain("SHOW INDEX");
      expect(statements).toMatch(/DELETE .* LIMIT 10/);
      expect(statements).not.toContain("$1");
    });

    test("a lookup in a PostgreSQL database sends only PostgreSQL statements", async () => {
      const statements = await lookupStatements(
        "postgres://u:p@h/mysql_import"
      );

      expect(statements).toContain("pg_indexes");
      expect(statements).toMatch(/DELETE .*\$1/);
      expect(statements).not.toContain("SHOW INDEX");
      expect(statements).not.toMatch(/DELETE .*\?/);
      expect(statements).not.toContain("`");
    });

    describe("SQLite files", () => {
      const originalDirectory = process.cwd();
      let directory;
      let log;

      beforeEach(() => {
        directory = mkdtempSync(join(tmpdir(), "idempot-"));
        process.chdir(directory);
        log = spyOn(console, "error").mockImplementation(() => {});
      });

      afterEach(() => {
        log.mockRestore();
        process.chdir(originalDirectory);
        rmSync(directory, { recursive: true });
      });

      test.each([
        ["./postgres-cache.db", "postgres-cache.db"],
        ["sqlite://mysql-cache.db", "mysql-cache.db"],
        ["./idempotency-cache", "idempotency-cache"]
      ])("%p saves its records in the file", async (connectionString, name) => {
        const first = new BunSqlIdempotencyStore(connectionString);
        await first.startProcessing("key", "fp", 60000);
        await first.close();
        expect(existsSync(name)).toBe(true);

        const second = new BunSqlIdempotencyStore(connectionString);
        const { byKey } = await second.lookup("key", "fp");
        await second.close();
        expect(byKey.status).toBe("processing");
      });

      test("no connection string selects the default file", async () => {
        const instance = new BunSqlIdempotencyStore();
        await instance.close();

        expect(existsSync("idempotency.db")).toBe(true);
      });

      describe("while another connection holds the write lock", () => {
        let lockHolder;

        afterEach(() => {
          lockHolder.close();
        });

        const holdWriteLock = () => {
          lockHolder = new Database("locked.db");
          lockHolder.run("BEGIN IMMEDIATE");
        };

        const timeUntilError = async (operation, expected) => {
          const start = performance.now();
          await expect(operation()).rejects.toMatchObject(expected);
          return performance.now() - start;
        };

        test.each([
          ["lookup", ["key", "fp"]],
          ["startProcessing", ["key", "fp", 60000]],
          ["complete", ["key", { status: 200, headers: {}, body: "" }]]
        ])("%s waits for the lock before it fails", async (method, args) => {
          const instance = new BunSqlIdempotencyStore("locked.db");
          holdWriteLock();

          const elapsed = await timeUntilError(
            () => instance[method](...args),
            { code: "SQLITE_BUSY" }
          );
          await instance.close();

          expect(elapsed).toBeGreaterThanOrEqual(100);
          expect(elapsed).toBeLessThan(500);
        });

        test("the creation of the table waits for the lock before it fails", async () => {
          holdWriteLock();

          // Before version 1.5, Bun continues after the locked CREATE TABLE and
          // reports only the error of the last statement.
          const elapsed = await timeUntilError(
            async () => new BunSqlIdempotencyStore("locked.db"),
            {
              message: expect.stringMatching(
                /^(database is locked|no such table: main\.idempotency_records)$/
              )
            }
          );

          expect(elapsed).toBeGreaterThanOrEqual(100);
          expect(elapsed).toBeLessThan(500);
        });
      });

      test("mysql:3306/app does not open a server connection", () => {
        expect(() => new BunSqlIdempotencyStore("mysql:3306/app")).toThrow(
          "unable to open database file"
        );
      });

      test("warns about a server address without a scheme", async () => {
        const instance = new BunSqlIdempotencyStore(
          "user:secret@postgres:5432"
        );
        await instance.close();

        expect(instance.isSqlite).toBe(true);
        expect(log).toHaveBeenCalledTimes(1);
        expect(log.mock.calls[0].join()).toContain("needs a scheme");
        expect(log.mock.calls[0].join()).not.toContain("secret");
      });

      test("warns before it fails to open a server address", () => {
        expect(
          () => new BunSqlIdempotencyStore("user:secret@postgres:5432/app")
        ).toThrow("unable to open database file");

        expect(log).toHaveBeenCalledTimes(1);
        expect(log.mock.calls[0].join()).not.toContain("secret");
      });

      test.each([
        "./user@example.db",
        "sqlite://user@example.db",
        "sqlite:user@example.db",
        "file:user@example.db",
        ":memory:",
        undefined
      ])("does not warn about %p", async (connectionString) => {
        const instance = new BunSqlIdempotencyStore(connectionString);
        await instance.close();

        expect(log).not.toHaveBeenCalled();
      });
    });
  });

  test("parseRecord reads the BIGINT text that Bun returns", () => {
    expect(store.parseRecord({ expires_at: "1766570000000" }).expiresAt).toBe(
      1766570000000
    );
  });

  describe("lookup", () => {
    test("returns null for non-existent key", async () => {
      const result = await store.lookup("non-existent", "fingerprint123");

      expect(result.byKey).toBeNull();
      expect(result.byFingerprint).toBeNull();
    });

    test("finds record by key after insert", async () => {
      await store.startProcessing("key1", "fp1", 60000);

      const result = await store.lookup("key1", "fp1");

      expect(result.byKey).not.toBeNull();
      expect(result.byKey.key).toBe("key1");
      expect(result.byKey.fingerprint).toBe("fp1");
      expect(result.byKey.status).toBe("processing");
    });

    test("finds record by fingerprint", async () => {
      await store.startProcessing("key1", "fp1", 60000);

      const result = await store.lookup("different-key", "fp1");

      expect(result.byFingerprint).not.toBeNull();
      expect(result.byFingerprint.fingerprint).toBe("fp1");
    });

    test("cleans up expired records during lookup", async () => {
      await store.startProcessing("expired-key", "fp1", -1000);

      const result = await store.lookup("expired-key", "fp1");

      expect(result.byKey).toBeNull();
    });

    test("does not return an expired record the purge could not reclaim", async () => {
      // More expired rows than the LIMIT 10 purge can reclaim, with the
      // target expiring last so it survives; only the guard can hide it.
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

    test("does not return expired records by fingerprint", async () => {
      // Negative TTL inserts an already-expired record; the purge may
      // reclaim it and the expiry guard must hide it either way.
      await store.startProcessing("expired-key", "expired-fp", -1000);

      const result = await store.lookup("other-key", "expired-fp");

      expect(result.byKey).toBeNull();
      expect(result.byFingerprint).toBeNull();
    });
  });

  describe("startProcessing", () => {
    test("creates processing record", async () => {
      await store.startProcessing("key1", "fp1", 60000);

      const result = await store.lookup("key1", "fp1");

      expect(result.byKey).not.toBeNull();
      expect(result.byKey.status).toBe("processing");
      expect(result.byKey.response).toBeUndefined();
    });

    test("stores correct expiration time", async () => {
      const ttlMs = 60000;
      const beforeTime = Date.now() + ttlMs;

      await store.startProcessing("key1", "fp1", ttlMs);

      const result = await store.lookup("key1", "fp1");
      const afterTime = Date.now() + ttlMs;

      expect(result.byKey.expiresAt).toBeGreaterThanOrEqual(beforeTime);
      expect(result.byKey.expiresAt).toBeLessThanOrEqual(afterTime);
    });

    test("throws IdempotencyKeyExistsError on duplicate key", async () => {
      await store.startProcessing("dup-key", "fp1", 60000);

      await expect(
        store.startProcessing("dup-key", "fp2", 60000)
      ).rejects.toThrow("Idempotency key already exists: dup-key");
    });

    test("reclaims an expired row for the same key", async () => {
      await store.startProcessing("stale-key", "old-fp", 60000);
      await store.complete("stale-key", {
        status: 200,
        headers: {},
        body: "old"
      });

      // Force the record to look expired.
      store.db
        .prepare("UPDATE idempotency_records SET expires_at = ? WHERE key = ?")
        .run(Date.now() - 1000, "stale-key");

      // Different fingerprint: an expired row must be reclaimable regardless
      // of the old payload, exactly like a purged row would be.
      await store.startProcessing("stale-key", "new-fp", 60000);

      const result = await store.lookup("stale-key", "new-fp");
      expect(result.byKey).not.toBeNull();
      expect(result.byKey.status).toBe("processing");
      expect(result.byKey.fingerprint).toBe("new-fp");
      expect(result.byKey.response).toBeUndefined();

      // A live row must still be a conflict.
      await expect(
        store.startProcessing("stale-key", "other-fp", 60000)
      ).rejects.toThrow("Idempotency key already exists: stale-key");
    });

    test("propagates non-constraint driver errors unchanged", async () => {
      // A NOT NULL violation (fingerprint undefined) is not a duplicate-key
      // constraint; it must propagate rather than be translated to 409.
      await expect(
        store.startProcessing("fresh-key", undefined, 60000)
      ).rejects.toThrow(/NOT NULL/);
    });
  });

  describe("complete", () => {
    test("updates record to complete with response", async () => {
      await store.startProcessing("key1", "fp1", 60000);

      await store.complete("key1", {
        status: 201,
        headers: { "content-type": "application/json" },
        body: '{"id":"123"}'
      });

      const result = await store.lookup("key1", "fp1");

      expect(result.byKey.status).toBe("complete");
      expect(result.byKey.response).not.toBeUndefined();
      expect(result.byKey.response.status).toBe(201);
      expect(result.byKey.response.headers).toEqual({
        "content-type": "application/json"
      });
      expect(result.byKey.response.body).toBe('{"id":"123"}');
    });

    test("throws error for non-existent key", async () => {
      await expect(
        store.complete("non-existent", {
          status: 200,
          headers: {},
          body: ""
        })
      ).rejects.toThrow("No record found for key: non-existent");
    });
  });

  describe("schema management", () => {
    test("runs schema DDL once per store instance", async () => {
      const store = new BunSqlIdempotencyStore(
        "mysql://user:pass@localhost:3306/test"
      );
      const statements = [];
      replaceConnections(store, async (sql) => {
        statements.push(sql);
        if (sql.startsWith("SHOW INDEX")) {
          throw Object.assign(new Error("no such table"), { errno: 1146 });
        }
        return sql.startsWith("UPDATE") ? { affectedRows: 1 } : [];
      });

      await store.lookup("key1", "fp1");
      await store.startProcessing("key1", "fp1", 60000);
      await store.complete("key1", { status: 200, headers: {}, body: "" });
      await store.lookup("key2", "fp2");

      const ddlCount = statements.filter((sql) =>
        sql.includes("CREATE ")
      ).length;
      expect(ddlCount).toBe(1); // the table with its indexes, once
      await store.close();
    });

    test("continues when another instance creates the table at the same time", async () => {
      const store = new BunSqlIdempotencyStore(
        "postgres://user:pass@localhost:5432/test"
      );
      replaceConnections(store, async (sql) => {
        if (sql.includes("CREATE TABLE")) {
          throw new Error("duplicate key value violates unique constraint");
        }
        return sql.includes("information_schema.tables") ? [{}] : [];
      });

      expect((await store.lookup("key", "fp")).byKey).toBeNull();
    });

    test("reports the cause when the table cannot be created", async () => {
      const store = new BunSqlIdempotencyStore(
        "postgres://user:pass@localhost:5432/test"
      );
      const log = spyOn(console, "error").mockImplementation(() => {});
      replaceConnections(store, async (sql) => {
        if (sql.includes("CREATE TABLE")) {
          throw new Error("permission denied");
        }
        return [];
      });

      try {
        await expect(store.lookup("key", "fp")).rejects.toThrow(
          "permission denied"
        );
      } finally {
        log.mockRestore();
      }
    });
  });

  describe("first operations on a database server", () => {
    let log;

    beforeEach(() => {
      log = spyOn(console, "error").mockImplementation(() => {});
    });

    afterEach(() => {
      jest.useRealTimers();
      log.mockRestore();
    });

    /**
     * @param {(sql: string) => Promise<any>} unsafe
     * @returns {{store: BunSqlIdempotencyStore, setup: object}}
     */
    function createStoreWithDb(unsafe) {
      const store = new BunSqlIdempotencyStore(POSTGRES_URL);
      return { store, setup: replaceConnections(store, unsafe) };
    }

    test("limits connection attempts to 4 seconds by default", async () => {
      const store = new BunSqlIdempotencyStore(POSTGRES_URL);
      const setup = store.openSetupConnection();

      expect(store.db.options.connectionTimeout).toBe(4000);
      expect(setup.options.connectionTimeout).toBe(4000);
      await setup.close();
      await store.close();
    });

    test.each([
      "connectionTimeout",
      "connection_timeout",
      "connectTimeout",
      "connect_timeout"
    ])("keeps the connect limit in %s", async (name) => {
      const store = new BunSqlIdempotencyStore(POSTGRES_URL, { [name]: 9 });

      expect(store.db.options.connectionTimeout).toBe(9000);
      await store.close();
    });

    test("parallel first operations share one setup", async () => {
      const { store, setup } = createStoreWithDb(async (sql) =>
        sql.includes("pg_indexes") ? INDEXES : []
      );

      await Promise.all([
        store.lookup("a", "a"),
        store.lookup("b", "b"),
        store.startProcessing("c", "c", 60000)
      ]);

      expect(setup).toEqual({ opened: 1, closed: 1 });
      expect(log).not.toHaveBeenCalled();
    });

    test("runs the setup again after a failure and logs each cause once", async () => {
      const refused = Object.assign(new Error("refused"), { code: "A" });
      const denied = Object.assign(new Error("denied"), { code: "B" });
      const failures = [refused, refused, denied];
      const { store, setup } = createStoreWithDb(async (sql) => {
        if (!sql.includes("pg_indexes")) {
          return [];
        }
        if (failures.length > 0) {
          throw failures.shift();
        }
        return INDEXES;
      });

      for (const { message } of [...failures]) {
        await expect(store.lookup("key", "fp")).rejects.toThrow(message);
      }
      await store.lookup("key", "fp");

      expect(log.mock.calls.map(([, error]) => error)).toEqual([
        refused,
        denied
      ]);
      expect(setup).toEqual({ opened: 4, closed: 4 });
    });

    test("runs the MySQL setup again after a deadlock", async () => {
      const instance = new BunSqlIdempotencyStore(
        "mysql://user:pass@localhost:3306/test"
      );
      let creations = 0;
      replaceConnections(instance, async (sql) => {
        if (sql.startsWith("SHOW INDEX")) {
          throw Object.assign(new Error("no such table"), { errno: 1146 });
        }
        if (sql.includes("CREATE TABLE") && ++creations === 1) {
          throw Object.assign(new Error("Deadlock found"), { errno: 1213 });
        }
        return [];
      });

      expect((await instance.lookup("key", "fp")).byKey).toBeNull();
      expect(creations).toBe(2);
      expect(log).not.toHaveBeenCalled();
    });

    test.each([1205, 1213, "55P03"])(
      "runs the setup again on the same connection after lock error %p",
      async (errno) => {
        let attempts = 0;
        const { store, setup } = createStoreWithDb(async (sql) => {
          if (!sql.includes("pg_indexes")) {
            return [];
          }
          if (++attempts === 1) {
            throw Object.assign(new Error("locked"), { errno });
          }
          return INDEXES;
        });

        await store.lookup("key", "fp");

        expect(attempts).toBe(2);
        expect(setup).toEqual({ opened: 1, closed: 1 });
        expect(log).not.toHaveBeenCalled();
      }
    );

    test("names the last lock error as the cause when the setup stays blocked", async () => {
      jest.useFakeTimers();
      const errors = [1, 2].map((attempt) =>
        Object.assign(new Error(`locked ${attempt}`), { errno: "55P03" })
      );
      const stalled = Promise.withResolvers();
      let attempts = 0;
      const { store } = createStoreWithDb(async () => {
        if (attempts < errors.length) {
          throw errors[attempts++];
        }
        stalled.resolve();
        return new Promise(() => {});
      });

      const lookup = store.lookup("key", "fp");
      const failure = lookup.catch((error) => error);
      await stalled.promise;
      jest.advanceTimersByTime(5000);

      const error = await failure;
      expect(error.cause).toBe(errors[1]);
      const [[message, logged]] = log.mock.calls;
      expect(message).toBe("Failed to set up the idempotency table:");
      expect(logged.message).toBe(error.message);
      expect(logged.cause.message).toBe("locked 2");
    });

    test("the limit of the setup keeps the process running", async () => {
      const timers = spyOn(globalThis, "setTimeout");
      const { store } = createStoreWithDb(() => new Promise(() => {}));

      try {
        const lookup = store.lookup("key", "fp");
        lookup.catch(() => {});
        const limit = timers.mock.calls.findIndex(([, ms]) => ms === 5000);
        expect(timers.mock.results[limit].value.hasRef()).toBe(true);

        await store.close();
        await expect(lookup).rejects.toThrow("store is closed");
      } finally {
        timers.mockRestore();
      }
    });

    test("close ends the setup and its SQL instance before it closes the pool", async () => {
      const asked = Promise.withResolvers();
      const { store } = createStoreWithDb(async () => []);
      const closed = [];
      store.db.close = async () => closed.push("pool");
      store.openSetupConnection = () => ({
        reserve: async () => ({
          unsafe() {
            asked.resolve();
            return new Promise(() => {});
          },
          close: async (options) => closed.push(["connection", options])
        }),
        close: async () => closed.push("instance")
      });
      const lookup = store.lookup("key", "fp");
      lookup.catch(() => {});
      await asked.promise;

      await store.close();

      expect(closed).toEqual([
        ["connection", { timeout: 0 }],
        "instance",
        "pool"
      ]);
    });

    test("a stalled setup fails after 5 seconds and closes its connection", async () => {
      jest.useFakeTimers();
      const asked = Promise.withResolvers();
      const { store, setup } = createStoreWithDb(() => {
        asked.resolve();
        return new Promise(() => {});
      });

      const lookup = store.lookup("key", "fp");
      lookup.catch(() => {});
      await asked.promise;
      jest.advanceTimersByTime(4999);
      expect(setup.closed).toBe(0);
      jest.advanceTimersByTime(1);

      await expect(lookup).rejects.toThrow("did not finish in 5000 ms");
      expect(setup.closed).toBe(1);
      expect(log).toHaveBeenCalledTimes(1);
    });

    test.each(["arrives", "fails"])(
      "a connection that %s after the limit has no effect",
      async (outcome) => {
        jest.useFakeTimers();
        const { store, setup } = createStoreWithDb(async () => []);
        const arrival = Promise.withResolvers();
        const { reserve, close } = store.openSetupConnection();
        const connection = await reserve();
        store.openSetupConnection = () => ({
          reserve: () => arrival.promise,
          close
        });

        const lookup = store.lookup("key", "fp");
        lookup.catch(() => {});
        jest.advanceTimersByTime(5000);
        await expect(lookup).rejects.toThrow("did not finish");

        // An unhandled rejection makes bun fail this test.
        if (outcome === "arrives") {
          arrival.resolve(connection);
        } else {
          arrival.reject(new Error("timeout"));
        }
        await arrival.promise.catch(() => {});
        await Promise.resolve();
        expect(setup.closed).toBe(outcome === "arrives" ? 1 : 0);
        expect(log).toHaveBeenCalledTimes(1);
      }
    );

    /**
     * @param {(sql: string, params: any[]) => any} [reply] - for each statement
     *   after the setup
     */
    function createStoreWithSlowSetup(reply = () => []) {
      const asked = Promise.withResolvers();
      const table = Promise.withResolvers();
      const { store } = createStoreWithDb(async (sql, params) => {
        if (!sql.includes("pg_indexes")) {
          return reply(sql, params);
        }
        asked.resolve();
        await table.promise;
        return [];
      });
      return { store, asked: asked.promise, finishSetup: table.resolve };
    }

    test.each(["INSERT", "UPDATE"])(
      "the TTL of a claim with %s starts after the setup",
      async (statement) => {
        const claims = [];
        const { store, asked, finishSetup } = createStoreWithSlowSetup(
          (sql, params) => {
            if (!sql.startsWith(statement)) {
              return [];
            }
            claims.push(params);
            return { count: 1 };
          }
        );

        const claim = store.startProcessing("key", "fp", 60000);
        await asked;
        await sleep(50);
        const ready = Date.now();
        finishSetup();
        await claim;

        expect(claims[0][2]).toBeGreaterThanOrEqual(ready + 60000);
      }
    );

    test("complete waits for the setup", async () => {
      const statements = [];
      const { store, asked, finishSetup } = createStoreWithSlowSetup((sql) => {
        statements.push(sql);
        return { count: 1 };
      });

      const complete = store
        .complete("key", { status: 200, headers: {}, body: "" })
        .catch(() => {});
      await Promise.race([asked, sleep(100)]);
      await sleep(10);
      expect(statements).toEqual([]);

      finishSetup();
      await complete;
      expect(statements).toContainEqual(expect.stringMatching(/^\s*UPDATE/));
    });

    test("reports why the table was not created if the connection is lost", async () => {
      const { store } = createStoreWithDb(async (sql) => {
        if (sql.includes("CREATE TABLE")) {
          throw new Error("Connection closed");
        }
        if (sql.includes("information_schema")) {
          throw new Error("no connection");
        }
        return [];
      });

      await expect(store.lookup("key", "fp")).rejects.toThrow(
        "Connection closed"
      );
    });

    test("close ends a setup without a log", async () => {
      const asked = Promise.withResolvers();
      const { store, setup } = createStoreWithDb(() => {
        asked.resolve();
        return new Promise(() => {});
      });
      const lookup = store.lookup("key", "fp");
      lookup.catch(() => {});
      await asked.promise;

      await store.close();

      await expect(lookup).rejects.toThrow("store is closed");
      await expect(store.lookup("key", "fp")).rejects.toThrow(
        "store is closed"
      );
      expect(setup).toEqual({ opened: 1, closed: 1 });
      expect(log).not.toHaveBeenCalled();
    });

    describe("PostgreSQL indexes", () => {
      /**
       * @param {(sql: string) => Promise<any>} createIndex
       * @param {() => Promise<any>} [lookAgain] - the second look for indexes
       */
      function createStoreWithIndexes(createIndex, lookAgain) {
        let looks = 0;
        return createStoreWithDb(async (sql) => {
          if (sql.includes("CREATE INDEX")) {
            return createIndex(sql);
          }
          if (sql.includes("pg_indexes") && ++looks > 1) {
            return lookAgain();
          }
          return [];
        });
      }

      async function waitForLog() {
        while (log.mock.calls.length === 0) {
          await sleep(1);
        }
      }

      test("operations do not wait for an index, and close ends its creation", async () => {
        const started = Promise.withResolvers();
        const { store, setup } = createStoreWithIndexes(() => {
          started.resolve();
          return new Promise(() => {});
        });

        await store.lookup("key", "fp");
        await started.promise;
        await store.lookup("key", "fp");
        expect(setup).toEqual({ opened: 2, closed: 1 });

        await store.close();
        await sleep(20);
        expect(setup).toEqual({ opened: 2, closed: 2 });
        expect(log).not.toHaveBeenCalled();
      });

      test("each index has its own limit", async () => {
        jest.useFakeTimers();
        const started = [Promise.withResolvers(), Promise.withResolvers()];
        const logged = Promise.withResolvers();
        log.mockImplementation(() => logged.resolve());
        let creates = 0;
        const { store, setup } = createStoreWithIndexes(
          () => {
            started[creates++].resolve();
            return new Promise(() => {});
          },
          async () => []
        );

        await store.lookup("key", "fp");
        await started[0].promise;
        jest.advanceTimersByTime(5000);
        await started[1].promise;
        jest.advanceTimersByTime(4999);
        expect(setup.closed).toBe(2);
        jest.advanceTimersByTime(1);
        await logged.promise;

        const [message, cause] = log.mock.calls[0];
        expect(message).toEndWith("missing: idx_fingerprint, idx_expires_at");
        expect(cause.message).toContain("did not finish in 5000 ms");
        expect(setup).toEqual({ opened: 4, closed: 4 });
      });

      test("logs the name of a missing index with the cause", async () => {
        const cause = new Error("out of disk space");
        const { store } = createStoreWithIndexes(
          async (sql) => {
            if (sql.includes("idx_fingerprint")) {
              throw cause;
            }
          },
          async () => [{ name: "idx_expires_at" }]
        );

        await store.lookup("key", "fp");
        await waitForLog();

        expect(log.mock.calls).toEqual([
          [expect.stringMatching(/missing: idx_fingerprint$/), cause]
        ]);
      });

      test("tries to create an index only once when it is locked", async () => {
        const creates = [];
        const locked = Object.assign(new Error("locked"), { errno: "55P03" });
        const { store } = createStoreWithIndexes(
          async (sql) => {
            creates.push(sql);
            throw locked;
          },
          async () => []
        );

        await store.lookup("key", "fp");
        await waitForLog();

        expect(creates).toHaveLength(2);
        expect(log.mock.calls[0][1].message).toBe("locked");
      });

      test("logs nothing if another instance created the indexes", async () => {
        const looked = Promise.withResolvers();
        const { store } = createStoreWithIndexes(
          async () => {
            throw new Error("already exists");
          },
          async () => {
            looked.resolve();
            return INDEXES;
          }
        );

        await store.lookup("key", "fp");
        await looked.promise;
        await sleep(20);

        expect(log).not.toHaveBeenCalled();
      });

      test("logs the cause if it cannot look for the indexes again", async () => {
        const cause = new Error("connection lost");
        const { store } = createStoreWithIndexes(
          async () => {
            throw new Error("timeout");
          },
          async () => {
            throw cause;
          }
        );

        await store.lookup("key", "fp");
        await waitForLog();

        expect(log.mock.calls).toEqual([
          [expect.stringContaining("Failed to look for the indexes"), cause]
        ]);
      });

      test.each([
        ["a missing index", async () => []],
        [
          "a failed look for the indexes",
          async () => {
            throw errorWithSecret("connection lost");
          }
        ]
      ])("logs %s with only the safe fields", async (_, lookAgain) => {
        const { store } = createStoreWithIndexes(async () => {
          throw errorWithSecret("connection lost");
        }, lookAgain);

        await store.lookup("key", "fp");
        await waitForLog();

        const [, error] = log.mock.calls[0];
        expect(error.message).toBe("connection lost");
        expect(error.code).toBe("XX000");
        expect(error.client).toBeUndefined();
      });
    });
  });

  describe("close", () => {
    test("closes database connection", () => {
      const tempStore = new BunSqlIdempotencyStore("sqlite://:memory:");

      expect(() => tempStore.close()).not.toThrow();
    });
  });

  describe("behavior parity with SqliteIdempotencyStore", () => {
    test("handles complex response data", async () => {
      await store.startProcessing("key1", "fp1", 60000);

      const complexResponse = {
        status: 201,
        headers: {
          "content-type": "application/json",
          "x-custom-header": "value",
          "cache-control": "no-cache"
        },
        body: JSON.stringify({
          id: "order-123",
          items: [{ name: "widget", qty: 5 }],
          total: 100.5
        })
      };

      await store.complete("key1", complexResponse);

      const result = await store.lookup("key1", "fp1");

      expect(result.byKey.response.status).toBe(201);
      expect(result.byKey.response.headers).toEqual(complexResponse.headers);
      expect(result.byKey.response.body).toBe(complexResponse.body);
    });

    test("handles multiple concurrent operations", async () => {
      const operations = [];

      for (let i = 0; i < 10; i++) {
        operations.push(store.startProcessing(`key${i}`, `fp${i}`, 60000));
      }

      await Promise.all(operations);

      for (let i = 0; i < 10; i++) {
        const result = await store.lookup(`key${i}`, `fp${i}`);
        expect(result.byKey).not.toBeNull();
      }
    });
  });
});
