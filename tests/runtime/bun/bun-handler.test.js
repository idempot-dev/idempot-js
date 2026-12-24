import { expect, test } from "bun:test";
import { RACE_KEY } from "../../../packages/core/tests/race-store-helper.js";
import {
  createCaptureTestStore,
  trackCompletion,
  TEST_COOKIES,
  replayTestStores
} from "../../../packages/core/tests/replay-test-stores.js";
import { idempotency } from "../../../packages/frameworks/bun/index.js";
import { BunSqlIdempotencyStore } from "../../../packages/stores/bun-sql/index.js";

function postRequest() {
  return new Request("http://localhost/test", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Idempotency-Key": RACE_KEY
    },
    body: "{}"
  });
}

test("keeps original cookies without storing them", async () => {
  const { store, completed } = createCaptureTestStore();
  const handler = idempotency({ store, required: true })(async () => {
    const headers = new Headers({
      "content-type": "text/plain",
      "x-test": "sent"
    });
    for (const cookie of TEST_COOKIES) headers.append("SeT-CoOkIe", cookie);
    return new Response("sent response", { status: 201, headers });
  });

  const res = await handler(postRequest());
  expect(res.headers.getSetCookie()).toEqual(TEST_COOKIES);
  expect(await completed).toEqual({
    status: 201,
    headers: { "content-type": "text/plain", "x-test": "sent" },
    body: "sent response"
  });
});

for (const [scenario, store] of replayTestStores()) {
  test(`replays without stored cookies on ${scenario}`, async () => {
    const handler = idempotency({ store, required: true })(
      async () => new Response(null, { status: 500 })
    );
    const res = await handler(postRequest());

    expect(res.status).toBe(202);
    expect(await res.text()).toBe("saved response");
    expect(res.headers.get("x-test")).toBe("cached");
    expect(res.headers.get("x-idempotent-replayed")).toBe("true");
    expect(res.headers.getSetCookie()).toEqual([]);
  });
}

for (const [name, { status, body, type }] of Object.entries({
  "binary data": {
    status: 200,
    body: Buffer.from("89504e470d0a1a0a0000000dff", "hex"),
    type: "image/png"
  },
  "status 204": { status: 204, body: null }
})) {
  test(`replays ${name}`, async () => {
    const { store, completed } = trackCompletion(
      new BunSqlIdempotencyStore("sqlite://:memory:")
    );
    const handler = idempotency({ store })(
      async () =>
        new Response(body, {
          status,
          headers: type ? { "content-type": type } : {}
        })
    );

    const first = await handler(postRequest());
    await completed;
    const replay = await handler(postRequest());

    expect(replay.headers.get("x-idempotent-replayed")).toBe("true");
    expect(replay.status).toBe(status);
    expect(replay.headers.get("content-type")).toBe(
      first.headers.get("content-type")
    );
    // The adapter stores the body as text, so invalid UTF-8 becomes U+FFFD.
    const text = await first.text();
    expect(await replay.bytes()).toEqual(new Uint8Array(Buffer.from(text)));
  });
}
