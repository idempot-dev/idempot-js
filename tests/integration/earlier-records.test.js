import { test } from "tap";
import { generateFingerprint } from "../../packages/core/src/index.js";
import { createRequestFlow } from "../../packages/core/src/request-flow.js";
import { SqliteIdempotencyStore } from "../../packages/stores/sqlite/index.js";

const KEY = "earlier-record-key-1234567";
const BODY = '{"amount":100}';

// The shared store tests cover the replay of a record that did not expire.
test("sqlite - runs the handler for an expired record from an earlier version", async (t) => {
  const store = new SqliteIdempotencyStore({ path: ":memory:" });
  t.teardown(() => store.close());
  await store.startProcessing(KEY, await generateFingerprint(BODY), -1);
  await store.complete(KEY, { status: 201, headers: {}, body: "paid" });

  const outcome = await createRequestFlow({ store }).begin({
    method: "POST",
    url: "/payments",
    getHeader: (header) => (header === "idempotency-key" ? KEY : undefined),
    readBody: () => BODY
  });

  t.equal(outcome.kind, "run");
});
