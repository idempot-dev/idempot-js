// packages/core/tests/store-adapter-suite.js
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

const response = {
  status: 200,
  headers: { "content-type": "application/json" },
  body: '{"result":"ok"}'
};

/**
 * Run the shared store tests. Call this in the test file of each store.
 *
 * @param {Object} adapter
 * @param {string} adapter.name - Store name (e.g., "sqlite", "redis")
 * @param {(name: string, run: () => Promise<void>) => any} adapter.test - the
 *   test function of the runner, from tap or bun:test
 * @param {() => any} adapter.createStore - returns a store, or a promise of
 *   one. The stores can share a database, because each test has its own keys.
 */
export function runStoreTests({ name, test, createStore }) {
  /**
   * @param {string} title
   * @param {(store: any, key: string, fingerprint: string) => any} run
   */
  function storeTest(title, run) {
    test(`${name} - ${title}`, async () => {
      const store = await createStore();
      const id = randomUUID();
      try {
        await run(store, `key-${id}`, `fp-${id}`);
      } finally {
        await store.close();
      }
    });
  }

  storeTest("creates store", (store) => {
    assert.ok(store);
  });

  storeTest(
    "lookup returns null without a record",
    async (store, key, fingerprint) => {
      const result = await store.lookup(key, fingerprint);
      assert.equal(result.byKey, null);
      assert.equal(result.byFingerprint, null);
    }
  );

  storeTest("lookup finds record by key", async (store, key, fingerprint) => {
    await store.startProcessing(key, fingerprint, 60000);
    const { byKey } = await store.lookup(key, fingerprint);
    assert.equal(byKey.key, key);
  });

  storeTest(
    "lookup with different key and matching fingerprint",
    async (store, key, fingerprint) => {
      await store.startProcessing(key, fingerprint, 60000);
      const result = await store.lookup(`other-${key}`, fingerprint);
      assert.equal(result.byKey, null);
      assert.equal(result.byFingerprint.key, key);
      assert.equal(result.byFingerprint.fingerprint, fingerprint);
    }
  );

  storeTest(
    "startProcessing creates record with processing status",
    async (store, key, fingerprint) => {
      await store.startProcessing(key, fingerprint, 60000);
      const { byKey } = await store.lookup(key, fingerprint);
      assert.equal(byKey.status, "processing");
      assert.equal(byKey.fingerprint, fingerprint);
      assert.ok(byKey.expiresAt > Date.now());
    }
  );

  storeTest("complete stores response", async (store, key, fingerprint) => {
    await store.startProcessing(key, fingerprint, 60000);
    await store.complete(key, response);
    const { byKey } = await store.lookup(key, fingerprint);
    assert.equal(byKey.status, "complete");
    assert.deepEqual(byKey.response, response);
  });

  storeTest("complete throws on missing key", async (store, key) => {
    await assert.rejects(store.complete(key, response), /No record found/);
  });
}
