import { test } from "tap";
import { Buffer } from "node:buffer";
import { captureWebResponse } from "@idempot/core/request-flow";

for (const [scenario, body, status, bytes] of [
  ["text", "héllo", 201, Buffer.from("héllo")],
  [
    "binary data",
    new Uint8Array([0xff, 0x00, 0xfe]),
    200,
    Buffer.from([0xff, 0x00, 0xfe])
  ],
  ["no body", null, 204, Buffer.alloc(0)]
]) {
  test(`captures a response with ${scenario} and keeps its body readable`, async (t) => {
    const response = new Response(body, {
      status,
      headers: { "Content-Type": "text/x-test", "X-Custom": "value" }
    });

    const captured = await captureWebResponse(response);

    t.equal(captured.status, status);
    t.same(captured.headers, {
      "content-type": "text/x-test",
      "x-custom": "value"
    });
    t.same(Buffer.from(captured.body), bytes);
    t.equal(response.bodyUsed, false);
    t.same(Buffer.from(await response.arrayBuffer()), bytes);
  });
}
