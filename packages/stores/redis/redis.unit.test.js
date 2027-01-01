// packages/stores/redis/redis.unit.test.js
// This file runs the shared store adapter test suite via runStoreTests()
// then adds Redis-specific edge cases not covered by the shared tests.
// See packages/core/tests/store-adapter-suite.js for the shared tests.
// For property-based tests, see redis.properties.test.js
import { test } from "tap";
import sinon from "sinon";
import {
  IdempotencyClaimLostError,
  IdempotencyKeyExistsError
} from "@idempot/core";
import { RedisIdempotencyStore } from "@idempot/redis-store";
import { createFakeRedisClient } from "./tests/redis-test-helpers.js";
import { runStoreTests } from "../../core/tests/store-adapter-suite.js";

const RACE_KEY = "race-key-12345678901234567890";
const RACE_FP = "race-fp-12345678901234567890";

test("RedisIdempotencyStore - loser does not overwrite winner's record", async (t) => {
  const client = createFakeRedisClient();
  const store = new RedisIdempotencyStore({ client });

  await store.startProcessing(RACE_KEY, RACE_FP, 60000);
  const winningRecord = await client.get(`idempotency:${RACE_KEY}`);
  await t.rejects(
    store.startProcessing(RACE_KEY, "other-fingerprint", 60000),
    IdempotencyKeyExistsError
  );
  t.equal(await client.get(`idempotency:${RACE_KEY}`), winningRecord);
  t.equal(await client.get(`fingerprint:${RACE_FP}`), RACE_KEY);
  t.equal(await client.get("fingerprint:other-fingerprint"), null);

  const result = await store.lookup(RACE_KEY, RACE_FP);
  t.equal(
    result.byKey?.fingerprint,
    RACE_FP,
    "winner's record is intact after the loser loses the race"
  );
  t.end();
});

runStoreTests({
  name: "redis-unit",
  test,
  keepsExpired: false,
  // Redis rounds a time to live up to one second.
  expiryDelayMs: 1100,
  createStore: () => {
    const client = createFakeRedisClient();
    return new RedisIdempotencyStore({ client });
  }
});

test("RedisIdempotencyStore - with custom prefix", async (t) => {
  const client = createFakeRedisClient();
  const store = new RedisIdempotencyStore({
    client,
    prefix: "custom:"
  });

  await store.startProcessing("key-1", "fp-1", 60000);

  const result = await store.lookup("key-1", "fp-1");

  t.equal(result.byKey?.key, "key-1", "should find by key with custom prefix");
  t.end();
});

test("RedisIdempotencyStore - close calls client.quit", async (t) => {
  const client = createFakeRedisClient();
  const store = new RedisIdempotencyStore({ client });

  await store.close();

  t.equal(client.quit.calledOnce, true, "client.quit should be called once");
  t.end();
});

test("RedisIdempotencyStore - lookup rejects without pipeline results", async (t) => {
  const client = createFakeRedisClient();
  sinon.replace(
    client,
    "pipeline",
    sinon.fake.returns({
      get: () => {},
      setex: () => {},
      exec: sinon.fake.resolves(null)
    })
  );
  t.teardown(() => sinon.restore());

  const store = new RedisIdempotencyStore({ client });

  await t.rejects(
    store.lookup("test", "test"),
    /Redis returned no lookup results/
  );
});

test("RedisIdempotencyStore - lookup rejects when one read of the pipeline fails", async (t) => {
  for (const results of [
    [
      [new Error("Connection is closed."), null],
      [null, null]
    ],
    [
      [null, null],
      [new Error("Connection is closed."), null]
    ]
  ]) {
    const client = createFakeRedisClient();
    client.pipeline = () => ({ get() {}, exec: async () => results });
    const store = new RedisIdempotencyStore({ client });

    await t.rejects(store.lookup("test", "test"), /Connection is closed/);
  }
});

test("RedisIdempotencyStore - handles pipeline errors gracefully", async (t) => {
  const client = createFakeRedisClient();
  sinon.replace(
    client,
    "pipeline",
    sinon.fake.returns({
      get: () => {},
      setex: () => {},
      exec: sinon.fake.rejects(new Error("Connection is closed"))
    })
  );
  t.teardown(() => sinon.restore());

  const store = new RedisIdempotencyStore({ client });

  try {
    await store.lookup("test", "test");
    t.fail("should have thrown");
  } catch (err) {
    t.ok(err, "should throw error on connection failure");
  }
  t.end();
});

test("RedisIdempotencyStore - claim script receives two keys, a raw pointer, and the rounded TTL", async (t) => {
  const client = createFakeRedisClient();
  const store = new RedisIdempotencyStore({ client, prefix: "custom:" });

  await store.startProcessing("test-key", "test-fp", 1001);

  const args = client.eval.firstCall?.args;
  t.same(args?.slice(1, 4), [
    2,
    "custom:test-key",
    "fingerprint:custom:test-fp"
  ]);
  t.same(args?.slice(5), ["test-key", 2]);
});

test("RedisIdempotencyStore - completion script receives the time to live of the response in seconds", async (t) => {
  const client = createFakeRedisClient();
  const store = new RedisIdempotencyStore({ client });
  const claim = await store.startProcessing("test-key", "test-fp", 60000);

  await store.complete(
    "test-key",
    { status: 200, headers: {}, body: "test" },
    { claim, ttlMs: 1001 }
  );

  t.equal(client.eval.lastCall.args[6], 2);
});

test("RedisIdempotencyStore - completion with a claim does not increase a time to live of zero", async (t) => {
  const client = createFakeRedisClient();
  const store = new RedisIdempotencyStore({ client });
  const claim = await store.startProcessing("test-key", "test-fp", 60000);

  await store.complete(
    "test-key",
    { status: 200, headers: {}, body: "test" },
    { claim, ttlMs: 0 }
  );

  // Redis rejects this value.
  t.equal(client.eval.lastCall.args[6], 0);
});

test("RedisIdempotencyStore - claim script rejects an unexpected reply as an infrastructure error", async (t) => {
  const client = createFakeRedisClient();
  client.eval = sinon.fake.resolves(null);
  const store = new RedisIdempotencyStore({ client });

  const error = await store
    .startProcessing("test-key", "test-fp", 60000)
    .catch((error) => error);

  t.match(error, { message: "Unexpected Redis claim reply" });
  t.notOk(error instanceof IdempotencyKeyExistsError);
});

test("RedisIdempotencyStore - claim script propagates a connection error without retrying", async (t) => {
  const client = createFakeRedisClient();
  const driverError = new Error("Connection is closed");
  client.eval = sinon.fake.rejects(driverError);
  const store = new RedisIdempotencyStore({ client });

  const error = await store
    .startProcessing("test-key", "test-fp", 60000)
    .catch((error) => error);

  t.equal(error, driverError);
  t.equal(client.eval.callCount, 1);
  t.equal(await client.get("idempotency:test-key"), null);
  t.equal(await client.get("fingerprint:test-fp"), null);
});

test("RedisIdempotencyStore - claim script propagates an index write error and preserves the record", async (t) => {
  const client = createFakeRedisClient();
  const driverError = new Error("Redis denied the fingerprint write");
  client.eval = sinon.fake(
    async (_script, _keyCount, recordKey, _indexKey, record, _key, ttl) => {
      await client.setex(recordKey, ttl, record);
      throw driverError;
    }
  );
  const store = new RedisIdempotencyStore({ client });

  const error = await store
    .startProcessing("test-key", "test-fp", 60000)
    .catch((error) => error);

  t.equal(error, driverError);
  t.equal((await store.lookup("test-key", "test-fp")).byKey?.key, "test-key");
  t.equal(await client.get("fingerprint:test-fp"), null);
});

test("RedisIdempotencyStore - completion script rejects an unexpected reply as an infrastructure error", async (t) => {
  const client = createFakeRedisClient();
  const store = new RedisIdempotencyStore({ client });
  const claim = await store.startProcessing("test-key", "test-fp", 60000);
  client.eval = sinon.fake.resolves(null);

  const error = await store
    .complete(
      "test-key",
      { status: 200, headers: {}, body: "test" },
      { claim, ttlMs: 60000 }
    )
    .catch((error) => error);

  t.match(error, { message: "Unexpected Redis completion reply" });
  t.notOk(error instanceof IdempotencyClaimLostError);
});

test("RedisIdempotencyStore - a saved response creates a missing fingerprint entry", async (t) => {
  const client = createFakeRedisClient();
  const store = new RedisIdempotencyStore({ client });
  const claim = await store.startProcessing("test-key", "test-fp", 60000);
  await client.del("fingerprint:test-fp");

  await store.complete(
    "test-key",
    { status: 200, headers: {}, body: "test" },
    { claim, ttlMs: 60000 }
  );

  t.equal(await client.get("fingerprint:test-fp"), "test-key");
});

test("RedisIdempotencyStore - complete without a claim keeps a claim that starts during the call", async (t) => {
  const client = createFakeRedisClient();
  const store = new RedisIdempotencyStore({ client });
  await store.startProcessing("test-key", "old-fp", 60000);
  const { get } = client;
  client.get = async (name) => {
    const value = await get(name);
    client.get = get;
    await client.del("idempotency:test-key");
    await store.startProcessing("test-key", "new-fp", 50000);
    return value;
  };

  await t.rejects(
    store.complete("test-key", { status: 200, headers: {}, body: "test" }),
    IdempotencyClaimLostError
  );

  const { byKey } = await store.lookup("test-key", "new-fp");
  t.equal(byKey?.fingerprint, "new-fp");
  t.equal(byKey?.status, "processing");
});

test("RedisIdempotencyStore - complete without a claim keeps a later claim with the same expiry time", async (t) => {
  const client = createFakeRedisClient();
  const store = new RedisIdempotencyStore({ client });
  const clock = sinon.useFakeTimers({ now: Date.now(), toFake: ["Date"] });
  t.teardown(() => clock.restore());
  await store.startProcessing("test-key", "old-fp", 60000);
  const { get } = client;
  client.get = async (name) => {
    const value = await get(name);
    client.get = get;
    await client.del("idempotency:test-key");
    await store.startProcessing("test-key", "new-fp", 60000);
    return value;
  };

  await t.rejects(
    store.complete("test-key", { status: 200, headers: {}, body: "test" }),
    IdempotencyClaimLostError
  );

  const { byKey } = await store.lookup("test-key", "new-fp");
  t.equal(byKey?.fingerprint, "new-fp");
});

test("RedisIdempotencyStore - complete without a claim keeps the remaining time to live, and at least one second", async (t) => {
  const client = createFakeRedisClient();
  const store = new RedisIdempotencyStore({ client });
  const clock = sinon.useFakeTimers({ now: Date.now(), toFake: ["Date"] });
  t.teardown(() => clock.restore());
  await store.startProcessing("test-key", "test-fp", 1500);

  for (const [elapsedMs, ttlSeconds] of [
    [400, 2],
    [600, 1],
    [600, 1]
  ]) {
    clock.tick(elapsedMs);
    await store.complete("test-key", {
      status: 200,
      headers: {},
      body: "test"
    });
    t.equal(client.eval.lastCall.args[6], ttlSeconds);
  }
});

test("RedisIdempotencyStore - lookup ignores a fingerprint entry of an earlier record", async (t) => {
  const client = createFakeRedisClient();
  const store = new RedisIdempotencyStore({ client });
  await store.startProcessing("key-1", "fp-1", 60000);
  await client.del("idempotency:key-1");
  await store.startProcessing("key-1", "fp-2", 60000);

  t.equal(await client.get("fingerprint:fp-1"), "key-1");
  t.equal((await store.lookup("key-2", "fp-1")).byFingerprint, null);
  t.equal((await store.lookup("key-1", "fp-1")).byFingerprint, null);
});

test("RedisIdempotencyStore - lookup reads a record one time if the index has the same key", async (t) => {
  const client = createFakeRedisClient();
  const store = new RedisIdempotencyStore({ client });
  await store.startProcessing("key-1", "fp-1", 60000);

  const { byKey, byFingerprint } = await store.lookup("key-1", "fp-1");

  t.equal(byKey?.key, "key-1");
  t.same(byFingerprint, byKey);
  t.equal(client.get.callCount, 0);
});

test("RedisIdempotencyStore - lookup finds a record by fingerprint that starts after the read by key", async (t) => {
  const client = createFakeRedisClient();
  const store = new RedisIdempotencyStore({ client });
  await store.startProcessing("key-1", "fp-1", 60000);
  client.pipeline = () => ({
    get() {},
    exec: async () => [
      [null, null],
      [null, "key-1"]
    ]
  });

  const { byKey, byFingerprint } = await store.lookup("key-1", "fp-1");

  t.equal(byKey, null);
  t.equal(byFingerprint?.key, "key-1");
});

test("RedisIdempotencyStore - lookup finds a record with an empty key by its fingerprint", async (t) => {
  const client = createFakeRedisClient();
  const store = new RedisIdempotencyStore({ client });
  await store.startProcessing("", "fp-1", 60000);

  for (const key of ["", "key-2"]) {
    t.equal((await store.lookup(key, "fp-1")).byFingerprint?.key, "");
  }
});

test("RedisIdempotencyStore - lookup does not read a record without a fingerprint entry", async (t) => {
  const client = createFakeRedisClient();
  const store = new RedisIdempotencyStore({ client });

  await store.lookup("key-1", "fp-1");

  t.equal(client.get.callCount, 0);
});

test("RedisIdempotencyStore - lookup handles deleted fingerprint record", async (t) => {
  const client = createFakeRedisClient();
  const store = new RedisIdempotencyStore({ client });

  await store.startProcessing("key-1", "fp-1", 60000);

  await client.del("idempotency:key-1");

  const result = await store.lookup("key-2", "fp-1");

  t.equal(result.byKey, null, "byKey should be null");
  t.equal(
    result.byFingerprint,
    null,
    "byFingerprint should be null when record deleted"
  );
  t.equal(await client.get("fingerprint:fp-1"), "key-1");
  t.end();
});

test("RedisIdempotencyStore - constructor throws without a client", async (t) => {
  const expected = /requires a `client` option/;

  t.throws(() => new RedisIdempotencyStore(), expected);
  t.throws(
    () => new RedisIdempotencyStore({ host: "redis.internal" }),
    expected
  );
});

test("RedisIdempotencyStore - constructor throws for a prefix that can mix records with the index", async (t) => {
  const client = createFakeRedisClient();

  for (const prefix of ["", "fingerprint:", "fingerprint:app:"]) {
    t.throws(
      () => new RedisIdempotencyStore({ client, prefix }),
      /requires a `prefix` that is not empty/
    );
  }
  t.equal(
    new RedisIdempotencyStore({ client, prefix: "fingerprint" }).prefix,
    "fingerprint"
  );
});
