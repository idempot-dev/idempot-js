import sinon from "sinon";
import { CLAIM_AND_INDEX, COMPLETE_AND_INDEX } from "../scripts.js";

/**
 * Creates an in-memory store that simulates Redis operations
 * @returns {Map<string, any> & {expiryTimers: Map<string, number>}}
 */
function createInMemoryStore() {
  const store = new Map();
  store.expiryTimers = new Map();
  return store;
}

/**
 * Creates a fake Redis client for unit testing using sinon fakes
 * Uses an in-memory Map to simulate Redis operations
 *
 * @returns {object} Fake Redis client with sinon spies
 */
export function createFakeRedisClient() {
  const store = createInMemoryStore();

  /** @param {string} key */
  function read(key) {
    if (store.expiryTimers.get(key) <= Date.now()) {
      store.delete(key);
    }
    return store.get(key) ?? null;
  }

  /** Do the steps of the script that completes a claim. */
  function completeClaim(
    recordKey,
    indexKey,
    record,
    key,
    ttlSeconds,
    claimedExpiresAt,
    newExpiresAt
  ) {
    const current = JSON.parse(read(recordKey));
    if (current?.expiresAt !== claimedExpiresAt) {
      const isRepeat =
        current?.status === "complete" && current.expiresAt === newExpiresAt;
      return isRepeat ? "saved" : "lost";
    }
    const expiresAt = Date.now() + ttlSeconds * 1000;
    store.set(recordKey, record);
    store.expiryTimers.set(recordKey, expiresAt);
    if ((read(indexKey) ?? key) === key) {
      store.set(indexKey, key);
      store.expiryTimers.set(indexKey, expiresAt);
    }
    return "saved";
  }

  const client = {
    __store: store,

    get: sinon.fake(async (key) => read(key)),

    setex: sinon.fake(async (key, ttlSeconds, value) => {
      store.set(key, value);
      store.expiryTimers.set(key, Date.now() + ttlSeconds * 1000);
      return "OK";
    }),

    del: sinon.fake(async (key) => {
      const existed = store.has(key);
      store.delete(key);
      return existed ? 1 : 0;
    }),

    ttl: sinon.fake(async (key) => {
      const expiry = store.expiryTimers.get(key);
      if (!expiry) {
        return -2;
      }
      const remaining = Math.ceil((expiry - Date.now()) / 1000);
      return remaining > 0 ? remaining : -2;
    }),

    quit: sinon.fake.resolves(undefined),

    eval: sinon.fake(
      async (script, _keyCount, recordKey, indexKey, ...args) => {
        if (script === COMPLETE_AND_INDEX) {
          return completeClaim(recordKey, indexKey, ...args);
        }
        if (script !== CLAIM_AND_INDEX) {
          throw new Error("The fake client does not know this script");
        }
        const [record, key, ttlSeconds] = args;
        if (read(recordKey)) {
          return "exists";
        }
        const expiresAt = Date.now() + ttlSeconds * 1000;
        store.set(recordKey, record);
        store.set(indexKey, key);
        store.expiryTimers.set(recordKey, expiresAt);
        store.expiryTimers.set(indexKey, expiresAt);
        return "claimed";
      }
    ),

    pipeline() {
      const keys = [];
      return {
        get(key) {
          keys.push(key);
          return this;
        },
        async exec() {
          // ioredis returns the error of each command.
          return keys.map((key) =>
            client.quit.called
              ? [new Error("Connection is closed."), null]
              : [null, read(key)]
          );
        }
      };
    }
  };

  return client;
}
