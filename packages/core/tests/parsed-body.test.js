import { test } from "tap";
import { Readable } from "node:stream";
import { createParsedBodyReader } from "@idempot/core/request-flow";

const DOCS_URL = "https://example.com/order";
const JSON_HEADERS = {
  "content-type": "application/json",
  "content-length": "7"
};

function unreadRequest(headers) {
  return Object.assign(Readable.from(['{"a":1}']), { headers });
}

async function readRequest(headers) {
  const request = unreadRequest(headers);
  await request.toArray();
  return request;
}

for (const [scenario, body, text] of [
  ["an object", { a: 1 }, '{"a":1}'],
  ["an empty object", {}, "{}"],
  ["a string", "text", "text"],
  ["an empty string", "", ""],
  ["null", null, ""],
  ["0", 0, ""],
  ["undefined", undefined, ""]
]) {
  test(`gives the text of ${scenario} that a parser read`, async (t) => {
    const warnings = t.capture(console, "warn");
    const readBody = createParsedBodyReader(DOCS_URL);

    t.equal(readBody(await readRequest(JSON_HEADERS), body), text);
    t.equal(warnings().length, 0);
  });
}

for (const [scenario, headers, body] of [
  ["a content length", JSON_HEADERS, undefined],
  ["a chunked body", { "transfer-encoding": "chunked" }, undefined],
  ["the empty body of Express 4", JSON_HEADERS, {}]
]) {
  test(`warns about an unread request with ${scenario}`, async (t) => {
    const warnings = t.capture(console, "warn");

    createParsedBodyReader(DOCS_URL)(unreadRequest(headers), body);

    const [{ args }, ...others] = warnings();
    t.equal(others.length, 0);
    t.match(args[0], "no parser read it");
    t.ok(args[0].endsWith(DOCS_URL));
    t.same(args[1], { contentType: headers["content-type"] });
  });
}

for (const [scenario, headers, body] of [
  ["no body", {}, undefined],
  ["an empty body", { "content-length": "0" }, undefined],
  ["an object that the host parsed", JSON_HEADERS, { a: 1 }],
  ["a string that the host parsed", JSON_HEADERS, "text"]
]) {
  test(`does not warn about an unread request with ${scenario}`, async (t) => {
    const warnings = t.capture(console, "warn");

    createParsedBodyReader(DOCS_URL)(unreadRequest(headers), body);

    t.equal(warnings().length, 0);
  });
}

test("each reader warns only one time", async (t) => {
  const warnings = t.capture(console, "warn");
  for (const readBody of [
    createParsedBodyReader(DOCS_URL),
    createParsedBodyReader(DOCS_URL)
  ]) {
    readBody(unreadRequest(JSON_HEADERS));
    readBody(unreadRequest(JSON_HEADERS));
  }
  t.equal(warnings().length, 2);
});
