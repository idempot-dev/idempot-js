// packages/core/tests/store-adapter-suite.js
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import sinon from "sinon";
import { generateFingerprint } from "../src/index.js";
import { createRequestFlow } from "../src/request-flow.js";

const response = {
  status: 200,
  headers: { "content-type": "application/json" },
  body: '{"result":"ok"}'
};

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
 * @param {boolean} [adapter.keepsExpired] - false if the database itself removes
 *   a record when its time ends
 * @param {number} [adapter.expiryDelayMs] - how long to wait until the store
 *   expires a record that has a time to live of 1 ms
 */
export function runStoreTests({
  name,
  test,
  createStore,
  keepsExpired = true,
  expiryDelayMs = 20
}) {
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
    "the request flow replays a record from an earlier version",
    async (store, key) => {
      const body = '{"amount":100}';
      await store.startProcessing(key, await generateFingerprint(body), 60000);
      await store.complete(key, response);

      const outcome = await createRequestFlow({ store }).begin({
        method: "POST",
        url: "/payments",
        getHeader: (header) => (header === "idempotency-key" ? key : undefined),
        readBody: () => body
      });

      assert.equal(outcome.kind, "replay");
      assert.deepEqual(
        Buffer.from(outcome.response.body),
        Buffer.from(response.body)
      );
    }
  );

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
      await sleep(expiryDelayMs);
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
      await sleep(expiryDelayMs);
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
      await sleep(expiryDelayMs);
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

  runClaimTests(storeTest, keepsExpired, expiryDelayMs);

  test(`${name} - lookup rejects when it cannot read`, async () => {
    const store = await createStore();
    await store.close();
    await assert.rejects(async () => store.lookup("key", "fingerprint"));
  });
}

const TTL_MS = 60000;
const claimLost = {
  name: "IdempotencyClaimLostError",
  message: /^Claim lost for key: ./
};

/**
 * Test the calls that give `lockTtlMs` and a claim.
 * @param {(title: string, run: (store: any, key: string, fingerprint: string) => any) => void} storeTest
 * @param {boolean} keepsExpired
 * @param {number} expiryDelayMs
 */
function runClaimTests(storeTest, keepsExpired, expiryDelayMs) {
  const lateResponse = { ...response, body: "late" };
  const claimKey = (store, key, fingerprint, lockTtlMs) =>
    store.startProcessing(key, fingerprint, TTL_MS, { lockTtlMs });

  /** Claim a key, and claim it again after the lock of the first claim ended. */
  const claimTwice = async (store, key, fingerprint) => {
    const late = await claimKey(store, key, fingerprint, 1);
    await sleep(expiryDelayMs);
    const current = await claimKey(
      store,
      key,
      `current-${fingerprint}`,
      TTL_MS
    );
    return { late, current };
  };

  storeTest(
    "a claim holds the key only for lockTtlMs",
    async (store, key, fingerprint) => {
      const shortKey = `short-${key}`;
      await claimKey(store, key, fingerprint, TTL_MS);
      await claimKey(store, shortKey, fingerprint, 1);
      await sleep(expiryDelayMs);
      await assert.rejects(claimKey(store, key, fingerprint, TTL_MS), {
        name: "IdempotencyKeyExistsError"
      });
      await assertOneClaimWins(store, shortKey, fingerprint);
    }
  );

  storeTest(
    "a completed record stays for ttlMs after the completion",
    async (store, key, fingerprint) => {
      const start = Date.now();
      // The completion must run before the lock ends.
      const clock = sinon.useFakeTimers({ now: start, toFake: ["Date"] });
      try {
        const claim = await claimKey(store, key, fingerprint, 1);
        await store.complete(key, response, { claim, ttlMs: TTL_MS });
      } finally {
        clock.restore();
      }
      await sleep(expiryDelayMs);

      const { byKey } = await store.lookup(key, fingerprint);
      assert.equal(byKey.status, "complete");
      assert.deepEqual(byKey.response, response);
      assert.ok(byKey.expiresAt >= start + TTL_MS);
      const other = await store.lookup(`other-${key}`, fingerprint);
      assert.equal(other.byFingerprint?.key, key);
    }
  );

  storeTest(
    "a late completion does not change a claim in progress",
    async (store, key, fingerprint) => {
      const { late } = await claimTwice(store, key, fingerprint);
      await assert.rejects(
        store.complete(key, lateResponse, { claim: late, ttlMs: TTL_MS }),
        claimLost
      );

      const { byKey } = await store.lookup(key, fingerprint);
      assert.equal(byKey.status, "processing");
      assert.equal(byKey.fingerprint, `current-${fingerprint}`);
      assert.equal(byKey.response, undefined);
    }
  );

  storeTest(
    "a late completion does not change a completed record",
    async (store, key, fingerprint) => {
      const { late, current } = await claimTwice(store, key, fingerprint);
      await store.complete(key, response, { claim: current, ttlMs: TTL_MS });
      await sleep(5);
      await assert.rejects(
        store.complete(key, lateResponse, { claim: late, ttlMs: TTL_MS }),
        claimLost
      );

      const { byKey } = await store.lookup(key, fingerprint);
      assert.deepEqual(byKey.response, response);
    }
  );

  storeTest(
    "completions in the same millisecond keep the first response",
    async (store, key, fingerprint) => {
      const { late, current } = await claimTwice(store, key, fingerprint);
      const clock = sinon.useFakeTimers({ now: Date.now(), toFake: ["Date"] });
      try {
        await store.complete(key, response, { claim: current, ttlMs: TTL_MS });
        // Some stores cannot tell this call from a repeat, so it can succeed.
        await store
          .complete(key, lateResponse, { claim: late, ttlMs: TTL_MS })
          .catch((error) => assert.equal(error.name, claimLost.name));
      } finally {
        clock.restore();
      }

      const { byKey } = await store.lookup(key, fingerprint);
      assert.deepEqual(byKey.response, response);
    }
  );

  storeTest(
    "the same completion succeeds again in the same millisecond",
    async (store, key, fingerprint) => {
      const clock = sinon.useFakeTimers({ now: Date.now(), toFake: ["Date"] });
      try {
        // The record then has the same expiry time before and after the call.
        const claim = await claimKey(store, key, fingerprint, TTL_MS);
        await store.complete(key, response, { claim, ttlMs: TTL_MS });
        await store.complete(key, response, { claim, ttlMs: TTL_MS });
      } finally {
        clock.restore();
      }

      const { byKey } = await store.lookup(key, fingerprint);
      assert.deepEqual(byKey.response, response);
    }
  );

  storeTest(
    "a completion without a record creates none",
    async (store, key, fingerprint) => {
      const claim = await claimKey(store, `other-${key}`, fingerprint, TTL_MS);
      await assert.rejects(
        store.complete(key, response, { claim, ttlMs: TTL_MS }),
        claimLost
      );
      assert.equal((await store.lookup(key, fingerprint)).byKey, null);
    }
  );

  storeTest(
    `a late completion before another claim is ${keepsExpired ? "saved" : "rejected"}`,
    async (store, key, fingerprint) => {
      const claim = await claimKey(store, key, fingerprint, 1);
      await sleep(expiryDelayMs);
      // A handler can finish more than a second after its lock ended.
      const clock = sinon.useFakeTimers({
        now: Date.now() + 1100,
        toFake: ["Date"]
      });
      try {
        const completion = store.complete(key, response, {
          claim,
          ttlMs: TTL_MS
        });
        await (keepsExpired
          ? completion
          : assert.rejects(completion, claimLost));
      } finally {
        clock.restore();
      }

      const { byKey } = await store.lookup(key, fingerprint);
      assert.deepEqual(byKey?.response, keepsExpired ? response : undefined);
    }
  );

  storeTest(
    "a claim and a late completion at the same time do not mix",
    async (store, key, fingerprint) => {
      const keys = Array.from({ length: 50 }, (_, i) => `${key}-${i}`);
      const late = await Promise.all(
        keys.map((k) => claimKey(store, k, `late-${k}`, 1))
      );
      await sleep(expiryDelayMs);
      await Promise.allSettled(
        keys.flatMap((k, i) => [
          store.complete(k, response, { claim: late[i], ttlMs: TTL_MS }),
          claimKey(store, k, `current-${k}`, TTL_MS)
        ])
      );

      for (const k of keys) {
        const { byKey } = await store.lookup(k, fingerprint);
        const isLate = byKey.fingerprint === `late-${k}`;
        assert.equal(byKey.status, isLate ? "complete" : "processing");
        assert.deepEqual(byKey.response, isLate ? response : undefined);
      }
    }
  );
}
