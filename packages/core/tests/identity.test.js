import { test } from "tap";
import {
  deriveScopeToken,
  buildRecordKey,
  validateIdempotencyKey
} from "@idempot/core";

test("deriveScopeToken - identical requests produce identical tokens", async (t) => {
  const first = await deriveScopeToken({ method: "POST", url: "/orders" });
  const second = await deriveScopeToken({ method: "POST", url: "/orders" });

  t.equal(first, second, "same request should yield the same token");
  t.match(first, /^[0-9a-f]{64}$/, "token should be a SHA-256 hex digest");
});

test("deriveScopeToken - method case does not change the token", async (t) => {
  const upper = await deriveScopeToken({ method: "POST", url: "/orders" });
  const lower = await deriveScopeToken({ method: "post", url: "/orders" });

  t.equal(lower, upper, "method should be normalised before hashing");
});

test("deriveScopeToken - a different method is a different operation", async (t) => {
  const post = await deriveScopeToken({ method: "POST", url: "/orders" });
  const patch = await deriveScopeToken({ method: "PATCH", url: "/orders" });

  t.not(post, patch, "POST and PATCH on one path should differ");
});

test("deriveScopeToken - a different path is a different operation", async (t) => {
  const orders = await deriveScopeToken({ method: "POST", url: "/orders" });
  const payments = await deriveScopeToken({ method: "POST", url: "/payments" });

  t.not(orders, payments, "two paths should differ");
});

test("deriveScopeToken - a different query string is a different operation", async (t) => {
  const plain = await deriveScopeToken({ method: "POST", url: "/orders" });
  const filtered = await deriveScopeToken({
    method: "POST",
    url: "/orders?dry_run=1"
  });
  const otherFilter = await deriveScopeToken({
    method: "POST",
    url: "/orders?dry_run=2"
  });

  t.not(plain, filtered, "a query string should distinguish the request");
  t.not(filtered, otherFilter, "query values should distinguish the request");
});

test("deriveScopeToken - scheme, host and port are ignored", async (t) => {
  const relative = await deriveScopeToken({
    method: "POST",
    url: "/orders?a=1"
  });
  const absolute = await deriveScopeToken({
    method: "POST",
    url: "https://api.example.com/orders?a=1"
  });
  const elsewhere = await deriveScopeToken({
    method: "POST",
    url: "http://internal.example:8080/orders?a=1"
  });

  t.equal(
    absolute,
    relative,
    "an absolute URL should reduce to path and query"
  );
  t.equal(elsewhere, relative, "host and port should not form part of it");
});

test("deriveScopeToken - a scheme-relative target is a different operation", async (t) => {
  const path = await deriveScopeToken({ method: "POST", url: "/orders" });
  const withAuthority = await deriveScopeToken({
    method: "POST",
    url: "//x.com/orders"
  });
  const bareHost = await deriveScopeToken({ method: "POST", url: "//orders" });
  const root = await deriveScopeToken({ method: "POST", url: "/" });

  t.not(
    withAuthority,
    path,
    "a //host target must not collapse onto the same path"
  );
  t.not(bareHost, root, "//orders must not collapse onto /");
});

test("deriveScopeToken - an unparseable absolute target still yields a token", async (t) => {
  const first = await deriveScopeToken({
    method: "POST",
    url: "https://exa mple.com/x"
  });
  const second = await deriveScopeToken({
    method: "POST",
    url: "https://exa mple.com/x"
  });

  t.match(first, /^[0-9a-f]{64}$/, "a rejected target should still be hashed");
  t.equal(second, first, "the same rejected target should stay one operation");
});

test("deriveScopeToken - an absolute target keeps its path and query as received", async (t) => {
  const targets = [
    "/orders?",
    "/a/../b",
    "/orders?recipient=O'Reilly",
    "/orders?recipient=O%27Reilly",
    "//x.com/orders"
  ];
  const tokens = new Set();
  for (const url of targets) {
    const origin = await deriveScopeToken({ method: "POST", url });
    const absolute = await deriveScopeToken({
      method: "POST",
      url: `https://api.example.com${url}`
    });
    t.equal(absolute, origin, `${url} should not depend on the origin`);
    tokens.add(origin);
  }
  t.equal(tokens.size, targets.length, "each target should stay distinct");
});

test("deriveScopeToken - an absolute target without a path is the root", async (t) => {
  const token = (url) => deriveScopeToken({ method: "POST", url });

  t.equal(await token("https://x.com"), await token("/"));
  t.equal(await token("https://x.com?a=1"), await token("/?a=1"));
  t.not(
    await token("https://x.com\\orders"),
    await token("https://x.com\\payments"),
    "a backslash must not hide the path inside the host"
  );
});

test("deriveScopeToken - a non-string url is rejected", async (t) => {
  for (const url of [undefined, null, 42, {}]) {
    await t.rejects(
      deriveScopeToken({ method: "POST", url }),
      { name: "TypeError", message: "url must be a string" },
      `url ${JSON.stringify(url)} must not collapse every route into one scope`
    );
  }
});

test("deriveScopeToken - a principal separates callers", async (t) => {
  const anonymous = await deriveScopeToken({ method: "POST", url: "/orders" });
  const alice = await deriveScopeToken({
    method: "POST",
    url: "/orders",
    principal: "alice"
  });
  const bob = await deriveScopeToken({
    method: "POST",
    url: "/orders",
    principal: "bob"
  });

  t.not(alice, anonymous, "a principal should change the token");
  t.not(alice, bob, "two principals should differ");
});

test("deriveScopeToken - an absent principal is the route-only token", async (t) => {
  const routeOnly = await deriveScopeToken({ method: "POST", url: "/orders" });
  const undefinedPrincipal = await deriveScopeToken({
    method: "POST",
    url: "/orders",
    principal: undefined
  });
  const nullPrincipal = await deriveScopeToken({
    method: "POST",
    url: "/orders",
    principal: null
  });
  const emptyPrincipal = await deriveScopeToken({
    method: "POST",
    url: "/orders",
    principal: ""
  });

  t.equal(undefinedPrincipal, routeOnly, "undefined should fall back");
  t.equal(nullPrincipal, routeOnly, "null should fall back");
  t.equal(emptyPrincipal, routeOnly, "an empty string should fall back");
});

test("deriveScopeToken - a non-string principal is rejected", async (t) => {
  for (const principal of [0, 42, {}, { id: "alice" }, ["alice"], false]) {
    await t.rejects(
      deriveScopeToken({ method: "POST", url: "/orders", principal }),
      TypeError,
      `principal ${JSON.stringify(principal)} should not be stringified into a scope`
    );
  }
});

test("deriveScopeToken - a newline in the route cannot stand in for a principal", async (t) => {
  const withPrincipal = await deriveScopeToken({
    method: "POST",
    url: "/orders",
    principal: "alice"
  });
  const newlineRoute = await deriveScopeToken({
    method: "POST",
    url: "/orders\nalice"
  });
  const newlinePrincipal = await deriveScopeToken({
    method: "POST",
    url: "/orders",
    principal: "a\nb"
  });
  const splitPrincipal = await deriveScopeToken({
    method: "POST",
    url: "/orders\na",
    principal: "b"
  });

  t.not(
    newlineRoute,
    withPrincipal,
    "a route newline must not add a principal"
  );
  t.not(
    newlinePrincipal,
    splitPrincipal,
    "a principal newline must not move into the route"
  );
});

test("deriveScopeToken - a principal cannot impersonate the route", async (t) => {
  const withPrincipal = await deriveScopeToken({
    method: "POST",
    url: "/orders",
    principal: "/payments"
  });
  const withPath = await deriveScopeToken({
    method: "POST",
    url: "/orders/payments"
  });

  t.not(
    withPrincipal,
    withPath,
    "a principal value must not be confused with a longer path"
  );
});

test("buildRecordKey - combines the token and the client key", async (t) => {
  const token = await deriveScopeToken({ method: "POST", url: "/orders" });
  const recordKey = buildRecordKey(token, "abc123456789012345678");

  t.equal(
    recordKey,
    `${token},abc123456789012345678`,
    "the token should prefix the client key"
  );
});

test("buildRecordKey - one client key under two operations differs", async (t) => {
  const orders = buildRecordKey(
    await deriveScopeToken({ method: "POST", url: "/orders" }),
    "abc123456789012345678"
  );
  const payments = buildRecordKey(
    await deriveScopeToken({ method: "POST", url: "/payments" }),
    "abc123456789012345678"
  );

  t.not(orders, payments, "one key on two routes should not share a record");
});

test("buildRecordKey - one operation under two clients differs", async (t) => {
  const token = await deriveScopeToken({ method: "POST", url: "/orders" });

  t.not(
    buildRecordKey(token, "alice-key-1234567890"),
    buildRecordKey(token, "bob-key-12345678901"),
    "different client keys should not share a record"
  );
});

test("buildRecordKey - a record key is never a valid client key", async (t) => {
  const token = await deriveScopeToken({ method: "POST", url: "/orders" });
  const recordKey = buildRecordKey(token, "abc123456789012345678");

  t.equal(
    validateIdempotencyKey(recordKey).valid,
    false,
    "a client must not be able to name another scope's record"
  );
});

test("deriveScopeToken - tokens are pinned, because stored records depend on them", async (t) => {
  t.equal(
    await deriveScopeToken({
      method: "POST",
      url: "/orders?a=1",
      principal: "alice"
    }),
    "a5476d076b237132f133a624ece0ed6a310a5e8539740f4f33b81a9f96725b03"
  );
  t.equal(
    await deriveScopeToken({ method: "POST", url: "/orders" }),
    "91a31f78058754b0a58a813d424de6e524a6b026c7dd421c9a44d92931377841"
  );
});
