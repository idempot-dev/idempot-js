import { test } from "tap";
import {
  prepareCachedResponse,
  prepareStoredResponse
} from "../src/stored-response.js";

const MARKER = "x-idempotent-body-encoding";

for (const [name, body, stored, marker] of [
  ["text", Buffer.from("é"), "é", "utf8"],
  ["an empty body", new ArrayBuffer(0), "", "utf8"],
  ["a byte order mark", Buffer.from([0xef, 0xbb, 0xbf, 0x61]), null, "utf8"],
  ["binary data", Buffer.from([0x89, 0xff]), "if8=", "base64"],
  ["a NUL character", Buffer.from("a\0b"), "YQBi", "base64"]
]) {
  test(`stores and restores ${name}`, async (t) => {
    const record = prepareStoredResponse({
      status: 200,
      headers: { "x-test": "sent" },
      body
    });
    if (stored !== null) {
      t.equal(record.body, stored);
    }
    t.equal(record.headers[MARKER], marker);

    const replay = prepareCachedResponse(record);
    t.same(replay.headers, {
      "x-test": "sent",
      "x-idempotent-replayed": "true"
    });
    t.same(replay.body, Buffer.from(body));
    t.equal(replay.text, marker === "utf8" ? record.body : undefined);
    t.equal(replay.isSentBody, true);
  });
}

test("prepareCachedResponse - drops the length of a record from an earlier version", async (t) => {
  const { headers } = prepareCachedResponse({
    status: 200,
    headers: {
      "content-length": 1000,
      "transfer-encoding": "chunked",
      "x-test": "sent"
    },
    body: ""
  });
  t.same(headers, { "x-test": "sent", "x-idempotent-replayed": "true" });
});

test("prepareCachedResponse - accepts a record without a body", async (t) => {
  const { body, text } = prepareCachedResponse({ status: 201, body: null });
  t.same(body, Buffer.alloc(0));
  t.equal(text, "");
});

test("prepareStoredResponse - removes cookies and a marker from the handler", async (t) => {
  t.same(
    prepareStoredResponse({
      status: 200,
      headers: {
        "SeT-CoOkIe": "a=1",
        "X-Idempotent-Body-Encoding": "base64",
        "x-test": "sent"
      },
      body: Buffer.from("aGk=")
    }),
    {
      status: 200,
      headers: { "x-test": "sent", [MARKER]: "utf8" },
      body: "aGk="
    }
  );
});

test("prepareStoredResponse - makes a string from each header value", async (t) => {
  const { headers } = prepareStoredResponse({
    status: 200,
    headers: { link: ["</a>", "</b>"], "x-count": 5, "x-test": "sent" },
    body: Buffer.from("")
  });
  t.strictSame(headers, {
    link: "</a>, </b>",
    "x-count": "5",
    "x-test": "sent",
    [MARKER]: "utf8"
  });
});

for (const status of [204, 205, 304]) {
  test(`prepareCachedResponse - has no body for status ${status}`, async (t) => {
    t.equal(
      prepareCachedResponse({ status, headers: {}, body: "" }).body,
      null
    );
  });
}

test("prepareCachedResponse - adds replay header", (t) => {
  const cached = {
    status: 200,
    headers: { "content-type": "application/json" },
    body: "{}"
  };
  const result = prepareCachedResponse(cached);
  t.equal(result.status, 200);
  t.equal(result.headers["x-idempotent-replayed"], "true");
  t.equal(result.headers["content-type"], "application/json");
  t.same(result.body, Buffer.from("{}"));
  t.end();
});

test("prepareCachedResponse - excludes stored cookies without changing the record", (t) => {
  const cookies = Object.freeze(["first=1", "second=2"]);
  const cached = Object.freeze({
    status: 202,
    headers: Object.freeze({ "sEt-CoOkIe": cookies, "x-test": "cached" }),
    body: "saved response"
  });

  t.same(prepareCachedResponse(cached), {
    status: 202,
    headers: { "x-test": "cached", "x-idempotent-replayed": "true" },
    body: Buffer.from("saved response"),
    text: "saved response",
    isSentBody: false
  });
  t.same(cached.headers, {
    "sEt-CoOkIe": ["first=1", "second=2"],
    "x-test": "cached"
  });
  t.end();
});

test("prepareCachedResponse - handles empty headers", (t) => {
  const cached = {
    status: 201,
    body: "created"
  };
  const result = prepareCachedResponse(cached);
  t.equal(result.status, 201);
  t.equal(result.headers["x-idempotent-replayed"], "true");
  t.same(result.body, Buffer.from("created"));
  t.end();
});
