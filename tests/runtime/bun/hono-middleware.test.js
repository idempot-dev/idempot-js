import { expect, test } from "bun:test";
import { Hono } from "hono";
import { RACE_KEY } from "../../../packages/core/tests/race-store-helper.js";
import { createRecordingStore } from "../../../packages/core/tests/replay-test-stores.js";
import { idempotency } from "../../../packages/frameworks/hono/index.js";

test("a mounted application gets the body behind the middleware", async () => {
  const { store } = createRecordingStore();
  const inner = new Hono();
  inner.post("/orders", async (c) => c.text(`got ${await c.req.text()}`));
  const app = new Hono();
  app.use(idempotency({ store }));
  app.mount("/v1", inner.fetch);

  const res = await app.request("/v1/orders", {
    method: "POST",
    headers: { "Idempotency-Key": RACE_KEY },
    body: '{"a":1}'
  });
  expect(res.status).toBe(200);
  expect(await res.text()).toBe('got {"a":1}');
});
