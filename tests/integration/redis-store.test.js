import { once } from "node:events";
import t from "tap";
import { IdempotencyKeyExistsError } from "@idempot/core";
import { RedisIdempotencyStore } from "../../packages/stores/redis/node-redis.js";
import { cleanupRedis, createRedisStore } from "./shared/redis.js";
import { createRedisReplyProxy } from "./shared/redis-reply-proxy.js";

const recordKey = (key) => `idempotency:${key}`;
const indexKey = (fingerprint) => `fingerprint:${fingerprint}`;

async function setup(t, options) {
  const fixture = await createRedisStore(options);
  const { client, store } = fixture;
  t.teardown(async () => {
    try {
      await client.del(
        recordKey("a"),
        recordKey("b"),
        indexKey("fa"),
        indexKey("fb")
      );
    } finally {
      await store.close();
    }
  });
  return fixture;
}

async function redisTimeMs(client) {
  const [seconds, micros] = await client.time();
  return Number(seconds) * 1000 + Math.floor(Number(micros) / 1000);
}

function holdWriteReply(client) {
  const applied = Promise.withResolvers();
  const release = Promise.withResolvers();
  const hold = async (result) => {
    const reply = await result;
    applied.resolve();
    await release.promise;
    return reply;
  };
  for (const command of ["eval", "set"]) {
    const send = client[command].bind(client);
    client[command] = (...args) => hold(send(...args));
  }
  const createPipeline = client.pipeline.bind(client);
  client.pipeline = (...args) => {
    const pipeline = createPipeline(...args);
    const exec = pipeline.exec.bind(pipeline);
    pipeline.exec = () => hold(exec());
    return pipeline;
  };
  return { applied: applied.promise, release: release.resolve };
}

t.test(
  "a rejected claim with a different fingerprint leaves the index intact",
  async (t) => {
    const { client, store } = await setup(t);

    await store.startProcessing("a", "fa", 60000);
    const record = await client.get(recordKey("a"));
    const pointer = await client.get(indexKey("fa"));
    t.equal(pointer, "a");

    await t.rejects(
      store.startProcessing("a", "fb", 60000),
      IdempotencyKeyExistsError
    );

    t.equal(await client.get(recordKey("a")), record);
    t.equal(await client.get(indexKey("fa")), pointer);
    t.equal(await client.get(indexKey("fb")), null);
    t.equal((await store.lookup("b", "fb")).byFingerprint, null);
  }
);

t.test(
  "a rejected claim cannot replace another record's fingerprint entry",
  async (t) => {
    const { client, store } = await setup(t);

    await store.startProcessing("a", "fa", 60000);
    await store.startProcessing("b", "fb", 60000);
    await t.rejects(
      store.startProcessing("a", "fb", 60000),
      IdempotencyKeyExistsError
    );

    t.equal(await client.get(indexKey("fb")), "b");
    t.equal((await store.lookup("a", "fb")).byFingerprint?.key, "b");
  }
);

t.test(
  "a rejected retry does not extend expiry with stringNumbers enabled",
  async (t) => {
    const { client, store } = await setup(t, { stringNumbers: true });
    const observer = client.duplicate({ stringNumbers: false });
    t.teardown(() => observer.quit());

    await client.ping();
    let before, after;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) {
        await observer.del(recordKey("a"), indexKey("fa"));
      }
      before = await redisTimeMs(observer);
      await store.startProcessing("a", "fa", 60001);
      after = await redisTimeMs(observer);
      if (after >= before && after - before < 500) {
        break;
      }
    }
    if (after < before || after - before >= 500) {
      t.fail(
        `No Redis TIME bracket under 500 ms after three attempts (last: ${after - before} ms)`
      );
      return;
    }

    const recordDeadline = await observer.pexpiretime(recordKey("a"));
    const indexDeadline = await observer.pexpiretime(indexKey("fa"));
    t.ok(
      recordDeadline >= before + 61000 && recordDeadline <= after + 61000,
      "record uses the rounded-up TTL"
    );
    t.equal(indexDeadline, recordDeadline);

    await t.rejects(
      store.startProcessing("a", "fa", 120001),
      IdempotencyKeyExistsError
    );

    t.equal(await observer.pexpiretime(recordKey("a")), recordDeadline);
    t.equal(await observer.pexpiretime(indexKey("fa")), indexDeadline);
    t.equal(await observer.get(indexKey("fa")), "a");
  }
);

t.test(
  "a mismatched fingerprint entry leaves the by-key result intact",
  async (t) => {
    const { client, store } = await setup(t);

    await store.startProcessing("a", "fa", 60000);
    const record = JSON.parse(await client.get(recordKey("a")));
    await client.set(indexKey("fb"), "a", "EX", 60);

    t.same(await store.lookup("a", "fb"), {
      byKey: record,
      byFingerprint: null
    });
    t.same(await store.lookup("b", "fb"), {
      byKey: null,
      byFingerprint: null
    });
    t.equal(await client.get(indexKey("fb")), "a");
  }
);

t.test("two keys can claim the same fingerprint", async (t) => {
  const { client, store } = await setup(t);

  await store.startProcessing("a", "fa", 60000);
  await store.startProcessing("b", "fa", 60000);

  t.equal((await store.lookup("a", "fa")).byKey?.key, "a");
  t.equal((await store.lookup("b", "fa")).byKey?.key, "b");
  t.equal((await store.lookup("a", "fa")).byFingerprint?.key, "b");

  await t.rejects(
    store.startProcessing("a", "fa", 60000),
    IdempotencyKeyExistsError
  );
  t.equal(await client.get(indexKey("fa")), "b");
});

t.test("stores with different prefixes have their own index", async (t) => {
  const { client } = await setup(t);
  const storeA = new RedisIdempotencyStore({ client, prefix: "app-a:" });
  const storeB = new RedisIdempotencyStore({ client, prefix: "app-b:" });
  t.teardown(() =>
    client.del("app-a:a", "app-b:b", indexKey("app-a:fa"), indexKey("app-b:fa"))
  );

  await storeA.startProcessing("a", "fa", 60000);
  await storeB.startProcessing("b", "fa", 60000);

  t.equal((await storeA.lookup("other", "fa")).byFingerprint?.key, "a");
  t.equal((await storeB.lookup("other", "fa")).byFingerprint?.key, "b");
});

t.test("a delayed claim reply cannot replace a live pointer", async (t) => {
  const { client, store } = await setup(t);
  const observer = client.duplicate();
  const otherStore = new RedisIdempotencyStore({ client: observer });
  t.teardown(() => otherStore.close());

  const { applied, release } = holdWriteReply(client);
  const claim = store.startProcessing("a", "fa", 60000);
  try {
    await Promise.race([applied, claim]);
    t.equal(
      await observer.get(indexKey("fa")),
      "a",
      "index is visible before the claimant receives its reply"
    );
    t.equal(await observer.pexpireat(recordKey("a"), 1), 1);
    await otherStore.startProcessing("b", "fa", 60000);
  } finally {
    release();
    await claim;
  }

  t.equal(
    await observer.get(indexKey("fa")),
    "b",
    "delayed claimant did not replace the live pointer"
  );
  t.equal((await otherStore.lookup("a", "fa")).byFingerprint?.key, "b");
});

for (const resend of [true, false]) {
  t.test(
    `a lost claim reply with automatic resend ${resend ? "on" : "off"}`,
    async (t) => {
      const { client: observer, store: otherStore } = await setup(t);
      const proxy = await createRedisReplyProxy(t, observer.options);
      const client = observer.duplicate({
        port: proxy.port,
        ...(resend
          ? {}
          : { autoResendUnfulfilledCommands: false, commandTimeout: 1000 })
      });
      const store = new RedisIdempotencyStore({ client });
      t.teardown(() => client.disconnect());

      let claimCommands = 0;
      const sendCommand = client.sendCommand.bind(client);
      client.sendCommand = (command, ...args) => {
        if (command.name === "eval") {
          claimCommands++;
        }
        return sendCommand(command, ...args);
      };

      await client.ping();
      const ready = once(client, "ready");
      const dropped = proxy.dropNextReply();
      const claim = store
        .startProcessing("a", "fa", 60000)
        .catch((error) => error);
      try {
        await dropped;
        t.equal(await observer.get(indexKey("fa")), "a");
        t.equal(await observer.pexpireat(recordKey("a"), 1), 1);
        await otherStore.startProcessing("b", "fa", 60000);
        t.equal(await observer.get(indexKey("fa")), "b");
      } finally {
        proxy.allowReconnect();
      }

      await ready;
      t.equal(await client.ping(), "PONG");
      const result = await claim;
      if (resend) {
        t.equal(result, undefined);
        t.equal(claimCommands, 2);
        t.equal(await observer.get(indexKey("fa")), "a");
        t.equal((await otherStore.lookup("b", "fa")).byFingerprint?.key, "a");
      } else {
        t.match(result?.message, /command timed out|connection is closed/i);
        t.equal(claimCommands, 1);
        t.equal(await observer.get(indexKey("fa")), "b");
        t.equal((await otherStore.lookup("a", "fa")).byFingerprint?.key, "b");
      }
    }
  );
}

t.test(
  "an index write denied by Redis leaves the claimed record",
  async (t) => {
    const { client: observer, store: observerStore, prefix } = await setup(t);
    const username = `${prefix}-claim`;
    const password = `${prefix}-password`;
    const record = `${prefix}:${recordKey("a")}`;
    const index = `${prefix}:${indexKey("fa")}`;
    let client;
    try {
      await observer.acl(
        "SETUSER",
        username,
        "on",
        `>${password}`,
        `(+eval ~${record} ~${index})`,
        `(+set ~${record})`
      );
      t.equal(
        await observer.acl(
          "DRYRUN",
          username,
          "EVAL",
          "return 1",
          2,
          record,
          index
        ),
        "OK"
      );
      t.equal(
        await observer.acl("DRYRUN", username, "SET", record, "value"),
        "OK"
      );
      t.match(
        await observer.acl("DRYRUN", username, "SET", index, "a"),
        /permission/i
      );

      client = observer.duplicate({
        username,
        password,
        enableReadyCheck: false
      });
      const store = new RedisIdempotencyStore({ client });
      const error = await store
        .startProcessing("a", "fa", 60000)
        .catch((error) => error);
      t.match(
        error?.message,
        /can't access at least one of the keys|ACL failure in script/i
      );
      t.notOk(error instanceof IdempotencyKeyExistsError);
      t.equal((await observerStore.lookup("a", "fa")).byKey?.key, "a");
      t.ok((await observer.pttl(recordKey("a"))) > 0);
      t.equal(await observer.get(indexKey("fa")), null);
    } finally {
      client?.disconnect();
      await observer.acl("DELUSER", username);
    }
  }
);

t.test("cleanupRedis deletes only the keys of its own client", async (t) => {
  const { client } = await setup(t);
  const { client: otherClient } = await setup(t);
  await client.set(recordKey("a"), "1", "EX", 60);
  await otherClient.set(recordKey("a"), "1", "EX", 60);

  await cleanupRedis(client);

  t.equal(await client.exists(recordKey("a")), 0);
  t.equal(await otherClient.exists(recordKey("a")), 1);
});
