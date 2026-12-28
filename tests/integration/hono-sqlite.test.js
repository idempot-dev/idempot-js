import t from "tap";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { idempotency } from "../../packages/frameworks/hono/index.js";
import { createSqliteStore, cleanupSqlite } from "./shared/sqlite.js";
import { identifyApiRequest, makeRequest } from "./shared/request.js";
import { createLostRaceStore } from "./shared/lost-race-store.js";

function createHonoSqliteApp(store) {
  const app = new Hono();
  app.use("*", idempotency({ store }));
  app.post("/api", async (c) => {
    const body = await c.req.json();
    store.db
      .prepare("INSERT INTO orders (data) VALUES (?)")
      .run(JSON.stringify(body));
    return c.json({ success: true, body });
  });
  return app;
}

t.beforeEach(async (t) => {
  const store = createSqliteStore();
  const app = createHonoSqliteApp(store);

  const server = serve({
    fetch: app.fetch,
    port: 0
  });

  await new Promise((resolve) => server.on("listening", resolve));
  const port = server.address().port;

  t.context.store = store;
  t.context.server = server;
  t.context.port = port;
});

t.afterEach(async (t) => {
  await t.context.store.close();
  t.context.server.close();
  await cleanupSqlite();
});

t.test("Hono + SQLite - first request creates record", async (t) => {
  const { store, port } = t.context;

  const { recordKey } = await identifyApiRequest({
    idempotencyKey: "test-key-12345678901234567890",
    body: { foo: "bar" }
  });
  const response = await makeRequest(port, {
    idempotencyKey: "test-key-12345678901234567890",
    body: { foo: "bar" }
  });

  t.equal(response.status, 200, "should return 200");
  t.same(
    response.body,
    { success: true, body: { foo: "bar" } },
    "should return correct body"
  );

  const records = store.db
    .prepare("SELECT * FROM idempotency_records WHERE key = ?")
    .all(recordKey);

  t.equal(records.length, 1, "should have one idempotency record");
  t.equal(records[0].key, recordKey, "key should match");
  t.equal(records[0].status, "complete", "status should be complete");

  const orders = store.db.prepare("SELECT * FROM orders").all();
  t.equal(orders.length, 1, "should have one order created");
});

t.test(
  "Hono + SQLite - duplicate request returns cached response and does not create duplicate records",
  async (t) => {
    const { store, port } = t.context;

    const { recordKey } = await identifyApiRequest({
      idempotencyKey: "test-key-dupe-123456789012345",
      body: { foo: "bar" }
    });
    const response1 = await makeRequest(port, {
      idempotencyKey: "test-key-dupe-123456789012345",
      body: { foo: "bar" }
    });
    const response2 = await makeRequest(port, {
      idempotencyKey: "test-key-dupe-123456789012345",
      body: { foo: "bar" }
    });

    t.equal(response1.status, 200, "first request should return 200");
    t.equal(response2.status, 200, "duplicate request should return 200");
    t.equal(
      response2.headers["x-idempotent-replayed"],
      "true",
      "duplicate should have replay header"
    );

    const idempotencyRecords = store.db
      .prepare("SELECT * FROM idempotency_records WHERE key = ?")
      .all(recordKey);

    t.equal(
      idempotencyRecords.length,
      1,
      "should still have one idempotency record"
    );

    const orders = store.db.prepare("SELECT * FROM orders").all();
    t.equal(
      orders.length,
      1,
      "should only have ONE order - duplicate request did not create another"
    );
  }
);

t.test(
  "Hono + SQLite - conflict with same fingerprint different key",
  async (t) => {
    const { store, port } = t.context;

    await makeRequest(port, {
      idempotencyKey: "test-key-conflict-a-123456789",
      body: { foo: "bar" }
    });
    const response2 = await makeRequest(port, {
      idempotencyKey: "test-key-conflict-b-123456789",
      body: { foo: "bar" }
    });

    t.equal(response2.status, 409, "should return 409 conflict");

    const orders = store.db.prepare("SELECT * FROM orders").all();
    t.equal(
      orders.length,
      1,
      "should only have one order despite two different idempotency keys (same fingerprint)"
    );
  }
);

t.test(
  "Hono + SQLite - lost insert race returns 409 when winner is still processing",
  async (t) => {
    const { store } = t.context;
    const key = "race-key-12345678901234567890";
    const { recordKey, fingerprint } = await identifyApiRequest({
      idempotencyKey: key,
      body: { foo: "bar" }
    });

    // Seed the winner's processing record directly on the real store so the
    // loser's insert hits the real driver's primary-key constraint.
    await store.startProcessing(recordKey, fingerprint, 60000);

    const wrapped = createLostRaceStore(store);
    const app = createHonoSqliteApp(wrapped);
    const server = serve({ fetch: app.fetch, port: 0 });
    await new Promise((resolve) => server.on("listening", resolve));
    const racePort = server.address().port;

    const response = await makeRequest(racePort, {
      idempotencyKey: key,
      body: { foo: "bar" }
    });
    server.close();

    t.equal(response.status, 409, "loser should get 409 conflict");
    t.match(response.body.type, /#section-2\.6$/, "conflict spec reference");
    t.equal(response.body.retryable, true, "conflict is retryable");
  }
);

t.test(
  "Hono + SQLite - lost race with different payload returns 422",
  async (t) => {
    const { store } = t.context;
    const key = "race-key-12345678901234567890";
    const { recordKey, fingerprint } = await identifyApiRequest({
      idempotencyKey: key,
      body: { foo: "bar" }
    });

    await store.startProcessing(recordKey, fingerprint, 60000);

    const wrapped = createLostRaceStore(store);
    const app = createHonoSqliteApp(wrapped);
    const server = serve({ fetch: app.fetch, port: 0 });
    await new Promise((resolve) => server.on("listening", resolve));
    const racePort = server.address().port;

    const response = await makeRequest(racePort, {
      idempotencyKey: key,
      body: { foo: "different" }
    });
    server.close();

    t.equal(response.status, 422, "loser should get 422 unprocessable");
    t.match(response.body.type, /#section-2\.2$/, "422 spec reference");
    t.equal(response.body.retryable, false, "422 is not retryable");
  }
);

t.test(
  "Hono + SQLite - lost race replays 200 when winner already completed",
  async (t) => {
    const { store } = t.context;
    const key = "race-complete-key-12345678901";
    const { recordKey, fingerprint } = await identifyApiRequest({
      idempotencyKey: key,
      body: { foo: "bar" }
    });

    await store.startProcessing(recordKey, fingerprint, 60000);
    await store.complete(recordKey, {
      status: 200,
      headers: { "content-type": "application/json" },
      body: '{"winner":true}'
    });

    const wrapped = createLostRaceStore(store);
    const app = createHonoSqliteApp(wrapped);
    const server = serve({ fetch: app.fetch, port: 0 });
    await new Promise((resolve) => server.on("listening", resolve));
    const racePort = server.address().port;

    const response = await makeRequest(racePort, {
      idempotencyKey: key,
      body: { foo: "bar" }
    });
    server.close();

    t.equal(response.status, 200, "loser gets 200 replay");
    t.equal(response.body.winner, true, "body is the winner's body");
    t.equal(response.headers["x-idempotent-replayed"], "true", "replay header");
  }
);

t.test(
  "Hono + SQLite - lost race re-lookup finds no record returns 409 (TTL expiry)",
  async (t) => {
    const { store } = t.context;
    const key = "race-expired-key-12345678901";
    const { recordKey, fingerprint } = await identifyApiRequest({
      idempotencyKey: key,
      body: { foo: "bar" }
    });

    await store.startProcessing(recordKey, fingerprint, 60000);

    // missRecheck: simulate the winner's record having expired (TTL) before
    // the loser's re-lookup runs. The loser still gets a 409.
    const wrapped = createLostRaceStore(store, { missRecheck: true });
    const app = createHonoSqliteApp(wrapped);
    const server = serve({ fetch: app.fetch, port: 0 });
    await new Promise((resolve) => server.on("listening", resolve));
    const racePort = server.address().port;

    const response = await makeRequest(racePort, {
      idempotencyKey: key,
      body: { foo: "bar" }
    });
    server.close();

    t.equal(response.status, 409, "no-record re-lookup returns 409");
    t.equal(response.body.retryable, true, "conflict is retryable");
  }
);

t.test(
  "Hono + SQLite - a retry with a different Host header gets a replay",
  async (t) => {
    const { port } = t.context;
    const send = (host) =>
      makeRequest(port, {
        idempotencyKey: "host-key-12345678901234567890",
        body: { foo: "bar" },
        headers: { host }
      });

    await send("a.example");
    const response = await send("b.example:8080");

    t.equal(response.status, 200);
    t.equal(response.headers["x-idempotent-replayed"], "true");
  }
);

t.test(
  "Hono + SQLite - a mounted application fails for a request without a body",
  async (t) => {
    const inner = new Hono();
    inner.post("/api", async (c) => c.text(`got ${await c.req.text()}`));
    const app = new Hono();
    app.onError((error, c) => c.text(error.name, 500));
    app.use(idempotency({ store: t.context.store }));
    app.mount("/v1", inner.fetch);
    const server = serve({ fetch: app.fetch, port: 0 });
    t.teardown(() => server.close());
    await new Promise((resolve) => server.on("listening", resolve));

    const response = await fetch(
      `http://localhost:${server.address().port}/v1/api`,
      {
        method: "POST",
        headers: { "idempotency-key": "mount-key-1234567890123456789" }
      }
    );

    t.equal(response.status, 500);
    t.equal(await response.text(), "TypeError");
  }
);
