// packages/core/tests/store-adapter-suite.js
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

const response = {
  status: 200,
  headers: { "content-type": "application/json" },
  body: '{"result":"ok"}'
};

// Redis rounds a time to live up to one second.
const EXPIRED_MS = 1100;

/**
 * Make sure that exactly one of ten simultaneous claims succeeds.
 *
 * @param {any} store
 * @param {string} key
 * @param {string} fingerprint
 */
async function assertOneClaimWins(store, key, fingerprint) {
  const fingerprints = Array.from(
    { length: 10 },
    (_, i) => `${fingerprint}-${i}`
  );
  const claims = await Promise.allSettled(
    fingerprints.map((fp) => store.startProcessing(key, fp, 60000))
  );
  const winners = fingerprints.filter(
    (_, i) => claims[i].status === "fulfilled"
  );
  assert.equal(winners.length, 1);
  assert.deepEqual(
    claims.flatMap((claim) =>
      claim.status === "rejected" ? [claim.reason.name] : []
    ),
    Array(9).fill("IdempotencyKeyExistsError")
  );

  for (const fp of fingerprints) {
    const { byKey, byFingerprint } = await store.lookup(key, fp);
    assert.equal(byKey.fingerprint, winners[0]);
    assert.equal(byKey.status, "processing");
    assert.equal(byKey.response, undefined);
    assert.equal(byFingerprint?.key, fp === winners[0] ? key : undefined);
  }
}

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
    "lookup finds the key and the fingerprint in different records",
    async (store, key, fingerprint) => {
      await store.startProcessing(key, fingerprint, 60000);
      await store.startProcessing(
        `other-${key}`,
        `other-${fingerprint}`,
        60000
      );
      const result = await store.lookup(`other-${key}`, fingerprint);
      assert.equal(result.byKey.key, `other-${key}`);
      assert.equal(result.byFingerprint.key, key);
    }
  );

  storeTest(
    "startProcessing creates record with processing status",
    async (store, key, fingerprint) => {
      await store.startProcessing(key, fingerprint, 60000);
      const { byKey } = await store.lookup(key, fingerprint);
      assert.equal(byKey.status, "processing");
      assert.equal(byKey.fingerprint, fingerprint);
      assert.equal(typeof byKey.expiresAt, "number");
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
    await assert.rejects(store.complete(key, response), {
      message: `No record found for key: ${key}`
    });
  });

  storeTest("one of many claims of a free key wins", assertOneClaimWins);

  storeTest(
    "one of many claims of an expired key wins",
    async (store, key, fingerprint) => {
      await store.startProcessing(key, fingerprint, 1);
      await store.complete(key, response);
      await sleep(EXPIRED_MS);
      await assertOneClaimWins(store, key, fingerprint);
    }
  );

  storeTest(
    "a rejected claim keeps the response",
    async (store, key, fingerprint) => {
      await store.startProcessing(key, fingerprint, 60000);
      await store.complete(key, response);
      await assert.rejects(
        store.startProcessing(key, `other-${fingerprint}`, 60000),
        {
          name: "IdempotencyKeyExistsError",
          message: `Idempotency key already exists: ${key}`
        }
      );
      const { byKey } = await store.lookup(key, fingerprint);
      assert.equal(byKey.fingerprint, fingerprint);
      assert.deepEqual(byKey.response, response);
    }
  );

  storeTest(
    "complete succeeds again with the same response",
    async (store, key, fingerprint) => {
      await store.startProcessing(key, fingerprint, 60000);
      await store.complete(key, response);
      await store.complete(key, response);
      const { byKey } = await store.lookup(key, fingerprint);
      assert.deepEqual(byKey.response, response);
    }
  );

  storeTest(
    "lookup does not return an expired record or its late response",
    async (store, key, fingerprint) => {
      await store.startProcessing(key, fingerprint, 1);
      await sleep(EXPIRED_MS);
      // A store can accept or reject a late response.
      await store.complete(key, response).catch(() => {});
      assert.deepEqual(await store.lookup(key, fingerprint), {
        byKey: null,
        byFingerprint: null
      });
    }
  );

  storeTest(
    "complete without a claim keeps the expiry time",
    async (store, key, fingerprint) => {
      await store.startProcessing(key, fingerprint, 60000);
      const { byKey: claimed } = await store.lookup(key, fingerprint);
      await sleep(5);
      await store.complete(key, response);
      const { byKey } = await store.lookup(key, fingerprint);
      assert.equal(byKey.expiresAt, claimed.expiresAt);
    }
  );

  storeTest(
    "complete without a claim replaces the response of a later claim",
    async (store, key, fingerprint) => {
      await store.startProcessing(key, fingerprint, 1);
      await sleep(EXPIRED_MS);
      await store.startProcessing(key, `later-${fingerprint}`, 60000);
      for (const body of ["while it runs", "after it completed"]) {
        await store.complete(key, { ...response, body });
        const { byKey } = await store.lookup(key, fingerprint);
        assert.equal(byKey.fingerprint, `later-${fingerprint}`);
        assert.equal(byKey.status, "complete");
        assert.equal(byKey.response.body, body);
      }
    }
  );

  test(`${name} - lookup rejects when it cannot read`, async () => {
    const store = await createStore();
    await store.close();
    await assert.rejects(async () => store.lookup("key", "fingerprint"));
  });
}
