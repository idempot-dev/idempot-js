import { test } from "tap";
import { generateFingerprint } from "../../packages/core/src/index.js";
import { createRequestFlow } from "../../packages/core/src/request-flow.js";
import { SqliteIdempotencyStore } from "../../packages/stores/sqlite/index.js";

const KEY = "earlier-record-key-1234567";
const BODY = '{"amount":100}';

for (const [name, ttlMs, kind] of [
  ["replays a record", 60_000, "replay"],
  ["runs the handler for an expired record", -1, "run"]
]) {
  test(`sqlite - ${name} from an earlier version`, async (t) => {
    const store = new SqliteIdempotencyStore({ path: ":memory:" });
    t.teardown(() => store.close());
    await store.startProcessing(KEY, await generateFingerprint(BODY), ttlMs);
    await store.complete(KEY, { status: 201, headers: {}, body: "paid" });

    const outcome = await createRequestFlow({ store }).begin({
      method: "POST",
      url: "/payments",
      getHeader: (header) => (header === "idempotency-key" ? KEY : undefined),
      readBody: () => BODY
    });

    t.equal(outcome.kind, kind);
  });
}
