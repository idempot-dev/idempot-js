import { sleep } from "bun";
import { describe, test, expect, beforeEach, spyOn } from "bun:test";
import { BunSqlIdempotencyStore } from "../../../packages/stores/bun-sql/index.js";

describe("BunSqlIdempotencyStore", () => {
  let store;

  beforeEach(() => {
    store = new BunSqlIdempotencyStore("sqlite://:memory:");
  });

  describe("initialization", () => {
    test("creates store with default path", () => {
      const defaultStore = new BunSqlIdempotencyStore();
      expect(defaultStore).toBeDefined();
      defaultStore.close();
    });

    test("creates store with custom connection string", () => {
      const customStore = new BunSqlIdempotencyStore(":memory:");
      expect(customStore).toBeDefined();
      customStore.close();
    });

    test("creates store with memory database", () => {
      expect(store).toBeDefined();
    });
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
      const db = (strings) => {
        statements.push(strings.join("?"));
        return Promise.resolve([]);
      };
      db.unsafe = (sql) => {
        statements.push(sql);
        if (sql.startsWith("UPDATE")) return Promise.resolve({ changes: 1 });
        return Promise.resolve([]);
      };
      db.close = () => {};
      store.db = db;

      await store.lookup("key1", "fp1");
      await store.startProcessing("key1", "fp1", 60000);
      await store.complete("key1", { status: 200, headers: {}, body: "" });
      await store.lookup("key2", "fp2");

      const ddlCount = statements.filter((sql) =>
        sql.includes("CREATE ")
      ).length;
      expect(ddlCount).toBe(3); // table + 2 indexes, once
      store.close();
    });

    test("continues when another instance creates the table at the same time", async () => {
      const store = new BunSqlIdempotencyStore(
        "postgres://user:pass@localhost:5432/test"
      );
      const db = async () => [];
      db.unsafe = async (sql) => {
        if (sql.includes("CREATE TABLE")) {
          throw new Error("duplicate key value violates unique constraint");
        }
        return sql.includes("information_schema.tables") ? [{}] : [];
      };
      store.db = db;

      expect((await store.lookup("key", "fp")).byKey).toBeNull();
    });

    test("reports the cause when the table cannot be created", async () => {
      const store = new BunSqlIdempotencyStore(
        "postgres://user:pass@localhost:5432/test"
      );
      const db = async () => [];
      db.unsafe = async (sql) => {
        if (sql.includes("CREATE TABLE")) throw new Error("permission denied");
        return [];
      };
      store.db = db;

      await expect(store.lookup("key", "fp")).rejects.toThrow(
        "permission denied"
      );
    });
  });

  describe("first operations on a database server", () => {
    /**
     * @param {(sql: string) => Promise<any>} unsafe
     * @returns {BunSqlIdempotencyStore}
     */
    function createStoreWithDb(unsafe) {
      const store = new BunSqlIdempotencyStore(
        "postgres://user:pass@localhost:5432/test"
      );
      store.db = Object.assign(async () => [], { unsafe });
      return store;
    }

    test("sets no connect limit", async () => {
      const store = new BunSqlIdempotencyStore(
        "postgres://user:pass@localhost:5432/test"
      );

      expect(store.db.options.connectionTimeout).toBeUndefined();
      await store.close();
    });

    test("parallel first operations each look for the table", async () => {
      let looks = 0;
      const store = createStoreWithDb(async (sql) => {
        if (sql.includes("pg_indexes")) looks++;
        return [];
      });

      await Promise.all([
        store.lookup("a", "a"),
        store.lookup("b", "b"),
        store.lookup("c", "c")
      ]);

      expect(looks).toBe(3);
    });

    test("a failed setup writes no log", async () => {
      const methods = ["error", "warn", "log"].map((name) =>
        spyOn(console, name).mockImplementation(() => {})
      );
      const store = createStoreWithDb(async () => {
        throw new Error("connection refused");
      });

      try {
        await expect(store.lookup("key", "fp")).rejects.toThrow(
          "connection refused"
        );
        for (const method of methods) expect(method).not.toHaveBeenCalled();
      } finally {
        for (const method of methods) method.mockRestore();
      }
    });

    test("the first operation waits for the indexes", async () => {
      const started = Promise.withResolvers();
      const index = Promise.withResolvers();
      const store = createStoreWithDb(async (sql) => {
        if (sql.includes("CREATE INDEX")) {
          started.resolve();
          await index.promise;
        }
        return [];
      });

      let done = false;
      const lookup = store.lookup("key", "fp").then(() => (done = true));
      await started.promise;
      await sleep(20);
      expect(done).toBe(false);

      index.resolve();
      await lookup;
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
