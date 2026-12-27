import assert from "node:assert/strict";
import { test } from "tap";
import * as fc from "fast-check";
import { identifyRequest } from "../src/request-identity.js";

const REQUEST = {
  method: "POST",
  url: "/orders?a=1",
  owner: undefined,
  key: "client-key",
  bodyFingerprint: "body-hash"
};

// These values are in the stores of applications. A change makes each stored
// record unreachable, and a retry then runs the handler again. They are
// the start of the output of `sha256sum`, for example for `["POST","/orders",null,"client-key"]`.
test("identifyRequest - gives the values that stored records have", (t) => {
  t.strictSame(identifyRequest(REQUEST), {
    recordKey:
      "v2,4c6f27028add166d9e7951b9fb9f817132cef7df041ed9ad5164b46588069",
    fingerprint:
      "v2,feb4c9502588797baa9f2fc2af35bbf5863947131b71cd6fb7a46c23a405c"
  });
  t.equal(
    identifyRequest({ ...REQUEST, owner: "user-1" }).recordKey,
    "v2,ad8fe3ffd9319831c481ec4082896b07bd777b492d1289e5b83d6e9c6fe26"
  );
  t.end();
});

for (const [name, change, isSameKey, isSameFingerprint] of [
  ["a different method", { method: "PATCH" }, false, false],
  ["a different path", { url: "/payments?a=1" }, false, false],
  ["a slash at the end of the path", { url: "/orders/?a=1" }, false, false],
  ["a path in upper case", { url: "/ORDERS?a=1" }, false, false],
  ["a percent-encoded path", { url: "/%6Frders?a=1" }, false, false],
  ["a dot segment", { url: "/a/../orders?a=1" }, false, false],
  ["an owner", { owner: "user-1" }, false, false],
  ["an owner with the text null", { owner: "null" }, false, false],
  ["a different query string", { url: "/orders?a=2" }, true, false],
  ["no query string", { url: "/orders" }, true, false],
  ["an empty query string", { url: "/orders?" }, true, false],
  ["a second question mark", { url: "/orders?a=1?b=2" }, true, false],
  ["a different body", { bodyFingerprint: "other" }, true, false],
  ["a different key", { key: "other" }, false, true],
  ["an origin", { url: "http://a.example:80/orders?a=1" }, true, true],
  ["another origin", { url: "HTTPS://[::1]/orders?a=1" }, true, true]
]) {
  test(`identifyRequest - ${name}`, (t) => {
    const first = identifyRequest(REQUEST);
    const second = identifyRequest({ ...REQUEST, ...change });
    t.equal(second.recordKey === first.recordKey, isSameKey, "record key");
    t.equal(
      second.fingerprint === first.fingerprint,
      isSameFingerprint,
      "fingerprint"
    );
    t.end();
  });
}

test("identifyRequest - a URL without a path has the path /", (t) => {
  const identify = (url) => identifyRequest({ ...REQUEST, url });
  t.strictSame(identify("http://a.example"), identify("/"));
  t.strictSame(identify("http://a.example?a=1"), identify("/?a=1"));
  t.end();
});

test("identifyRequest - keeps a path that looks like an origin", (t) => {
  const identify = (url) => identifyRequest({ ...REQUEST, url }).recordKey;
  t.not(identify("//a.example/orders"), identify("/orders"));
  t.not(identify("/http://a.example/orders"), identify("//orders"));
  t.end();
});

test("identifyRequest - does not encode the path", (t) => {
  const identify = (url) => identifyRequest({ ...REQUEST, url }).recordKey;
  t.not(identify("/a b"), identify("/a%20b"));
  t.end();
});

test("identifyRequest - keeps an origin in the query string", (t) => {
  const identify = (url) => identifyRequest({ ...REQUEST, url }).fingerprint;
  t.not(
    identify("/orders?to=https://a.example/x"),
    identify("/orders?to=https://b.example/x")
  );
  t.end();
});

/** Text with the characters that can hide a border between two values */
const text = fc.oneof(
  fc.string(),
  fc.string({ unit: fc.constantFrom('"', ",", "\\", "\n", "[", "]", "a") })
);
const requests = fc.record({
  method: fc.constantFrom("POST", "PATCH"),
  url: text.map((path) => `/${path}`),
  owner: fc.option(text, { nil: undefined }),
  key: text,
  bodyFingerprint: text
});

test("property: the values fit each store and are not valid client keys", (t) => {
  fc.assert(
    fc.property(requests, (request) => {
      const { recordKey, fingerprint } = identifyRequest(request);
      assert.match(recordKey, /^v2,[0-9a-f]{61}$/);
      assert.match(fingerprint, /^v2,[0-9a-f]{61}$/);
      assert.notEqual(recordKey, fingerprint);
    })
  );
  t.end();
});

/** The same text, cut two times into a path, an owner and a key */
const cutTwice = text.chain((value) => {
  const content = value.replaceAll("?", "");
  const cuts = fc
    .tuple(fc.nat(content.length), fc.nat(content.length))
    .map(([a, b]) => [Math.min(a, b), Math.max(a, b)]);
  return fc.record({
    content: fc.constant(content),
    first: cuts,
    second: fc.oneof(cuts, fc.constant(null))
  });
});

test("property: text that moves between the path, the owner and the key changes the record key", (t) => {
  fc.assert(
    fc.property(cutTwice, ({ content, first, second }) => {
      const recordKeyOf = ([ownerStart, keyStart]) =>
        identifyRequest({
          ...REQUEST,
          url: `/${content.slice(0, ownerStart)}`,
          owner: content.slice(ownerStart, keyStart),
          key: content.slice(keyStart)
        }).recordKey;
      const other = second ?? first;
      assert.equal(
        recordKeyOf(first) === recordKeyOf(other),
        first[0] === other[0] && first[1] === other[1]
      );
    })
  );
  t.end();
});

const origin = fc
  .tuple(
    fc.constantFrom("http", "https", "HTTP", "a+b-c.1"),
    fc.webAuthority({
      withIPv4: true,
      withIPv6: true,
      withPort: true,
      withUserInfo: true
    })
  )
  .map(([scheme, authority]) => `${scheme}://${authority}`);

test("property: the origin of the URL has no effect", (t) => {
  fc.assert(
    fc.property(origin, requests, (start, request) => {
      assert.deepEqual(
        identifyRequest({ ...request, url: start + request.url }),
        identifyRequest(request)
      );
    })
  );
  t.end();
});
