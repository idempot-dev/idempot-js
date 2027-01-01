---
title: Configuration - idempot-js
description: Configure idempotency middleware with custom TTL, key validation, field exclusions, and circuit breaker resilience settings. Production-ready defaults included.
---

# Configuration

idempot-js ships with production-ready defaults so you can focus on your application, not infrastructure configuration.

## Philosophy: Secure by Default

The library enforces sensible defaults that prioritize security and reliability.

## Configuration Options

An option with the value `undefined` gets its default, the same as an option that you omit.

An unknown option causes an error when you create the middleware, also in `resilience`. For example, `timeoutMS` in place of `timeoutMs` gives `Unknown option: resilience.timeoutMS`.

### Core Options

| Option           | Type               | Default               | Description                                                                                                                |
| ---------------- | ------------------ | --------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `store`          | `IdempotencyStore` | **required**          | Storage backend for persisting idempotency records                                                                         |
| `required`       | `boolean`          | `true`                | Whether requests must include an `Idempotency-Key` header                                                                  |
| `ttlMs`          | `number`           | `86400000` (24 hours) | Time in milliseconds that a saved response is available for replay, from 1 to 31536000000 (1 year)                         |
| `lockTtlMs`      | `number`           | `900000` (15 minutes) | Time in milliseconds that a request in progress holds its key, from 1 to 31536000000 (1 year). See [Lock time](#lock-time) |
| `minKeyLength`   | `number`           | `21`                  | Minimum allowed length for idempotency keys, from 21 to 255                                                                |
| `maxKeyLength`   | `number`           | `255`                 | Maximum allowed length for idempotency keys, from 21 to 255                                                                |
| `excludeFields`  | `string[]`         | `[]`                  | Body fields to exclude when generating the request fingerprint                                                             |
| `scope`          | `Function`         | `undefined`           | Gives the user of a request, so that users do not share keys. See [Separate users](#separate-users)                        |
| `resilience`     | `object`           | see below             | Circuit breaker and retry configuration                                                                                    |
| `retryAfterMs`   | `number \| false`  | `1000`                | Wait time in the `Retry-After` header for a request in progress                                                            |
| `errorFormatter` | `Function`         | `undefined`           | Transform RFC 9457 problem details into a custom error response body                                                       |

### Resilience Options

| Option                     | Type     | Default              | Description                                                                                                            |
| -------------------------- | -------- | -------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `timeoutMs`                | `number` | `500`                | Timeout in milliseconds for each store operation. For a lookup, this includes all attempts and the delays between them |
| `maxRetries`               | `number` | `3`                  | Maximum lookup attempts, including the first. 0 and 1 both give one attempt                                            |
| `retryDelayMs`             | `number` | `100`                | Delay in milliseconds between retry attempts                                                                           |
| `errorThresholdPercentage` | `number` | `50`                 | Error threshold percentage that triggers circuit breaker                                                               |
| `resetTimeoutMs`           | `number` | `30000` (30 seconds) | Time to wait before attempting to reset the circuit breaker                                                            |
| `volumeThreshold`          | `number` | `10`                 | Minimum number of requests before circuit breaker can trigger                                                          |

## Required Idempotency Keys

The middleware processes only `POST` and `PATCH`. Other methods, including `PUT` and `DELETE`, go directly to the handler even when they have no `Idempotency-Key` header.

By default, the middleware rejects requests without an `Idempotency-Key` header:

```javascript
import { idempotency } from "@idempot/hono-middleware";

// Default: keys are required
app.post("/orders", idempotency({ store }), handler);

// Allow requests without keys (not recommended for production)
app.post("/orders", idempotency({ store, required: false }), handler);
```

Setting `required: false` can be helpful during gradual rollout of idempotency protection.

## Identity of an operation

The middleware finds the record of a request by these values:

- The HTTP method
- The path that the server received, with the prefix of a router and before a rewrite
- The user, if you set [`scope`](#separate-users)
- The idempotency key

A client can thus use a key again on a different endpoint, and the handler of that endpoint runs. A retry must use the same URL. The middleware compares the path as text: `/orders` and `/orders/` are two operations, also if your framework sends them to the same handler.

The host is not part of the identity. If two hosts share a store and serve different tenants, return the tenant in `scope`. If two services share a table or a prefix, give each service its own, or combine the service name with the user in `scope`.

The query string is part of the payload. A request with the same key and a different query string gets a `422`. `excludeFields` has no effect on the query string.

A request with a new key and the payload of an earlier request gets a `409`, but only for the same method, path and user.

## Separate users

By default, all clients share their keys. If two users send the same key and the same body to the same endpoint, the second user gets the response of the first. To prevent this, set `scope`. It gets the request of the framework and returns the user:

::: code-group

```javascript [Hono]
app.use("/orders", authenticate);
app.post(
  "/orders",
  idempotency({
    store,
    scope: (c) => {
      const id = c.get("user")?.id;
      if (id === undefined) {
        throw new Error("The request has no user");
      }
      return id;
    }
  }),
  createOrder
);
```

```javascript [Express]
app.use(express.json(), authenticate);
app.post(
  "/orders",
  idempotency({
    store,
    scope: (req) => {
      const id = req.user?.id;
      if (id === undefined) {
        throw new Error("The request has no user");
      }
      return id;
    }
  }),
  createOrder
);
```

```javascript [Fastify]
const middleware = idempotency({
  store,
  scope: (request) => {
    const id = request.user?.id;
    if (id === undefined) {
      throw new Error("The request has no user");
    }
    return id;
  }
});
app.post("/orders", { preHandler: [authenticate, middleware] }, createOrder);
```

```javascript [Bun]
// The wrapper has no step before it, so an outer function finds the user.
const users = new WeakMap();
const createOrderOnce = idempotency({
  store,
  scope: (req) => {
    const id = users.get(req)?.id;
    if (id === undefined) {
      throw new Error("The request has no user");
    }
    return id;
  }
})(createOrder);

const routes = {
  "/orders": async (req, server) => {
    const user = await authenticate(req);
    if (!user) {
      return new Response(null, { status: 401 });
    }
    users.set(req, user);
    return createOrderOnce(req, server);
  }
};
```

:::

Obey these rules:

- Run the authentication before the middleware.
- Return a value that the server verified, for example the user ID of a session. Do not return a header that the client can set to any value.
- Return a value that stays the same for the user. Do not return a token, because a retry with a new token runs the handler again.
- If each request must have a user, throw an error for a request without one, as in the examples. The result `undefined` means that the request has no user. All requests without a user share their keys. If `scope` returns `req.user?.id` without a check, a missing user or ID removes the protection without an error.

The result must be a string that is not empty, a safe integer or `undefined`. An integer is equal to its text: `42` and `"42"` are the same user. The function must be synchronous and must not read the body.

If the function throws or returns a different value, the client gets a [`503`](../reference/errors.md#scope-unavailable) and the handler does not run. The middleware logs the error, so do not put a token in its message.

The middleware calls `scope` only for a request with a valid key that it processes.

To combine a tenant and a user, use `JSON.stringify`. Simple text such as `${tenant}-${user}` can be the same for two different pairs:

```javascript
idempotency({
  store,
  scope: (req) => {
    const { tenantId, id } = req.user ?? {};
    if (!tenantId || !id) {
      throw new Error("The request has no tenant or no user");
    }
    return JSON.stringify([tenantId, id]);
  }
});
```

Make sure that each value exists. `JSON.stringify` changes a missing value to `null`, and the middleware cannot find this error.

## Upgrade to records for each route

This section applies to the major versions of the framework packages that add `scope`. Earlier versions find a record only by the key and the body.

No table changes. The `key` column now contains a hash of the method, the path, the user and the key of the client. Hashes start with `v2,`. You cannot find a record by the key that the client sent. The log entries `Failed to cache response:` and `The idempotency record cannot be replayed:` contain that key.

### Changes for clients

| Request after a completed request                         | Earlier versions | Now              |
| --------------------------------------------------------- | ---------------- | ---------------- |
| The same key and body on a different path or method       | Replay           | The handler runs |
| The same key and a different body on a different path     | `422`            | The handler runs |
| A new key and the same body on a different path           | `409`            | The handler runs |
| The same key and body with a different query string       | Replay           | `422`            |
| A new key and the same body with a different query string | `409`            | The handler runs |

### Records from earlier versions

If an operation has no record, the middleware looks for a record from an earlier version with the same key. That record applies by the earlier rules until it expires, so a retry that a client sends after the upgrade gets its replay. The record also does not contain its path. Until it expires, a request with the same key to a different endpoint gets the old response or a `422`, and its handler does not run. A record from an earlier version with a different key has no effect. The handler thus runs for a new key with the payload of such a record.

A record from an earlier version does not contain its user. Until it expires, a different user with the same key and body gets its response, also if you set `scope`. If this risk is not acceptable, delete these records after the last server of the earlier version stops. A retry of a request with a deleted record runs the handler again. On a large MySQL table, a deletion without `LIMIT` can make requests fail with a `503`.

::: code-group

```sql [PostgreSQL and SQLite]
DELETE FROM idempotency_records WHERE key NOT LIKE 'v2,%';
```

```sql [MySQL]
-- Repeat this statement until it deletes 0 rows
DELETE FROM idempotency_records WHERE `key` NOT LIKE 'v2,%' LIMIT 1000;
```

```bash [Redis]
# For a different prefix, change the pattern. The pattern also matches the
# earlier records of each store with a prefix that starts with this prefix.
redis-cli --scan --pattern 'idempotency:*' |
  grep -v 'v2,[0-9a-f]\{61\}$' |
  tr '\n' '\0' |
  xargs -0 -r -n 100 redis-cli DEL
```

:::

Another service can write records with the key of the client to the same table. The middleware cannot tell them from records of an earlier version. Give that service a different table or prefix.

### Deploy the upgrade

- Set `scope` in the same deployment as the upgrade. If you add it later, or change what it returns, the middleware does not find the earlier records. A retry then runs the handler again.
- A server of an earlier version does not find the records of the new version. While both run, a retry on an old server runs the handler again. Two simultaneous requests, one on each version, also run it two times. If this is not acceptable, stop the old servers before you start the new ones.
- After a rollback, the earlier version does not find the records of the new version. A retry then runs the handler again.
- A new request now needs two lookups. If the store can read but cannot write, the failure rate of the circuit breaker is thus 33% and not 50%. An `errorThresholdPercentage` from 34 to 49 no longer opens the circuit in this case. The client still gets a `503`.

## Key Length Validation

Keys must be 21–255 characters. The 21-character minimum matches nanoid's default length, providing sufficient entropy to prevent collision attacks. The 255-character maximum prevents abuse through oversized keys.

Keys must not contain commas. This restriction exists because:

1. **RFC 7230 Compliance**: HTTP allows multiple headers with the same name to be combined with commas
2. **Structured Field Values**: The IETF draft defines `Idempotency-Key` as an Item Structured Header (RFC 8941)
3. **Practical Indistinguishability**: A key with commas is indistinguishable from multiple headers after HTTP processing

## Record Retention

Saved responses expire after 24 hours by default. This balances storage costs against the practical usefulness of replay protection—long enough for genuine retries, short enough to avoid indefinite state accumulation.

Adjust for your use case:

```javascript
// High-volume API: shorter retention
idempotency({ store, ttlMs: 60 * 60 * 1000 }); // 1 hour

// Financial operations: longer retention
idempotency({ store, ttlMs: 7 * 24 * 60 * 60 * 1000 }); // 7 days
```

### Expiration Policy

The middleware never replays an expired record. A lookup ignores any record whose `expires_at` is in the past, even when the row is still in the table.

Expired rows are removed during lookup. Most stores remove at most 10 rows per lookup, so removal scales with request traffic and no background job is required. A quiet service can keep expired rows for a long time. Reclaiming an expired key does not depend on this cleanup.

A retry that arrives after its record expired succeeds immediately. The claim reclaims any expired row for the key (clearing the stale response and restarting the TTL), so the retry is processed as a new request and its response is cached again. The same applies whatever the old payload was: an expired key is free.

Before reclaim-on-claim existed, such a retry could receive `409 Conflict` until a purge reached the row.

The draft specification leaves this policy to the resource. It only requires the resource to define the policy and publish it: see [SPEC section 2.3](https://datatracker.ietf.org/doc/html/draft-ietf-httpapi-idempotency-key-header-07#section-2.3).

## Lock time

A request holds its key while its handler runs. A retry gets a `409` during this time. The option `lockTtlMs` limits it, by default to 15 minutes. If the process stops before it saves a response, a retry after the lock time runs the handler again.

When the handler completes, the store saves the response for `ttlMs` from that moment. If `lockTtlMs` is more than `ttlMs`, the lock ends after `ttlMs`.

Set `lockTtlMs` to more than the time of your slowest handler plus the clock difference between your servers. If a handler runs for longer than the lock time, a retry can run it a second time:

```javascript
// The slowest handler takes 30 minutes
idempotency({ store, lockTtlMs: 60 * 60 * 1000 }); // 1 hour
```

If the store cannot save a response, for example during an outage, the client still gets that response. The middleware logs `Failed to cache response:`, and a retry after the lock time runs the handler again.

If a retry claimed the key, the store does not save the late response of the first request. The client of the first request still gets that response, and later retries get the response of the retry. The middleware logs [`Failed to cache response:`](../reference/errors.md#lost-claims) for the first request.

### Upgrade a wrapped store

If your application wraps or subclasses a store, make sure that:

- `startProcessing` and `complete` pass all their arguments to the store.
- `startProcessing` returns the value that the store returns.

If the wrapper drops the claim, a response is available only for the lock time. A later retry then runs the handler again without an error.

```javascript
class LoggedStore extends PostgresIdempotencyStore {
  async startProcessing(...args) {
    console.log("claim", args[0]);
    return super.startProcessing(...args);
  }

  async complete(...args) {
    console.log("complete", args[0]);
    return super.complete(...args);
  }
}
```

During a deployment, old and new versions can share a store. An old version can still replace the response of another request until you update all servers.

## Response bodies and replay

A replay has the same status, content type and body bytes as the original response. This includes binary data, streams and responses without a body.

The adapters keep the full body in memory and save it as text. If the body is not valid UTF-8, or if it contains a NUL character, they save it as base64. A base64 body needs about a third more storage. The internal header `x-idempotent-body-encoding` in each record has the encoding. The adapters do not send this header with a replay.

In Fastify, `onSend` hooks also run for a replay. A hook gets the stored body, which already went through all the hooks. A hook can set headers, but it cannot change the body, the content type or the content encoding. If a hook throws an error, the client still gets the stored response. To replace a replay, change the status in the hook and do not throw an error. For a record from an earlier version, the hooks change the body as before.

Earlier versions can store a wrong body for these responses. Those records stay wrong until they expire. An earlier version cannot decode a base64 body. If you roll back, that version replays the base64 text. It also sends the internal header to the client.

## Errors in the handler

If a handler throws an `Error` in Hono, Express or Fastify, the framework sends an error response, usually a `500`. The middleware saves this response in the same way as a successful one. A retry with the same key gets a replay of the error. The handler does not run again until the record expires after `ttlMs`, by default 24 hours. This also applies to a temporary error, for example a database timeout. Express 4 does not catch an error from an `async` handler: see the [Express guide](../frameworks/express.md#errors-in-the-handler).

A new key does not run the handler earlier if the body is the same. That request gets a `409` "Fingerprint conflict" until the record expires.

If the error occurs after the response starts, for example in a stream, the middleware has no full response to save. Retries then get a `409` until the [lock time](#lock-time) ends, and the next retry runs the handler again. An error response after a disconnect is also different: see [Client disconnects](#client-disconnects).

The Bun handler does not save a response when the handler throws an error. Retries get a `409` until the lock time ends, by default after 15 minutes. The next retry then runs the handler again. To replay an error response in Bun, return it from the handler: see [Errors in the Handler](../frameworks/bun.md#errors-in-the-handler).

## Client disconnects

If the client disconnects before it gets the response, the handler continues to run. When the handler ends the response, the adapter saves it, and a retry with the same key gets a replay.

Express and Fastify have these limits after a disconnect:

- The adapter does not save a response with a 5xx status, or with a body shorter than its `Content-Length`. The disconnect can cause such a response, although the operation was successful. Retries get a `409` until the [lock time](#lock-time) ends. The next retry then runs the handler again.
- If the client disconnects while it sends the request, the body parser can answer with a 4xx error. For HTTP/1, the adapter does not save the response to an incomplete request. For HTTP/2, Node does not show that the request is incomplete, so the adapter can save the error. To prevent this, run the middleware after the body parser, as in the framework guides.
- A stream usually fails, because the connection is closed. This includes a response that a plugin changes to a stream, for example `@fastify/compress`. The adapter then has no full response to save, and retries also get a `409`.
- If the handler calls `res.end()` after only a part of the body, and the response has no `Content-Length`, the adapter saves that part as the response. To prevent this, do not call `res.end()` before you write the full body.

In Bun, `req.signal` aborts when the client disconnects. If you give this signal to other work, for example to `fetch`, the handler can throw an error after the disconnect. The adapter does not save an error from a Bun handler, and retries get a `409` until the [lock time](#lock-time) ends. The next retry then runs the handler again. To prevent this, do not use `req.signal` for work that must complete.

## Cookies and replay

The adapters do not store `Set-Cookie` or replay it from existing records. The original response keeps its cookies. A replay keeps cookies that other middleware sets for that request.

An older adapter still stores cookies, even if it loads the fixed `@idempot/core`. If it loads an older core, it can also replay stored cookies.

Expiry prevents replay. It does not guarantee deletion. If you delete an unexpired record, the store can no longer detect a duplicate for that key.

Upgrade every instance that shares a store. To erase old cookies, use the cleanup process for your backend.

## Field Exclusions

Exclude fields that change on every request but don't affect the outcome:

```javascript
idempotency({
  store,
  excludeFields: [
    "timestamp", // Top-level field
    "$.metadata.requestId" // JSONPath for nested fields
  ]
});
```

This ensures requests with different timestamps but otherwise identical payloads are treated as duplicates.

The order of the entries has no effect.

A JSONPath must start with `$.`. Each other entry is the exact name of a top-level field. Thus `$['metadata']`, `$[*].id` and `metadata.requestId` usually exclude nothing, and the middleware does not report an error. Use `$.metadata`, `$.*.id` and `$.metadata.requestId`.

### Array items

A JSONPath can match the items of an array, for example `$.items[*]` or `$.items[?(@.type=='log')]`. The values of the matched items then have no effect, but the number of items does. To exclude the array and its length, use `$.items`.

If a filter fails on an item, for example because the item is `null`, the filter does not match that item. A filter that calls an unknown function matches no items, and the middleware does not report an error.

Do not use a script expression such as `$.items[(@.length-1)]`, because it causes an error for an empty array. Use `$.items[-1:]` for the last item.

A filter sees the original body, also the fields that other entries exclude.

#### Upgrade from `@idempot/core` 1.12.7 or earlier

In these versions, a wildcard, a slice or a filter does not exclude the first item of an array. A wildcard or a filter also does not exclude a field with an empty name, and the order of the entries can have an effect. After the upgrade, the fingerprint of a request with such entries can change. A retry of a request from before the upgrade then gets a `422` until the record expires.

### Numbers

The fingerprint uses the JavaScript value of each number in a JSON body. Integers above `Number.MAX_SAFE_INTEGER` can thus get the same fingerprint, for example `9007199254740992` and `9007199254740993`. Send such numbers as strings.

## Resilience Configuration

The middleware handles store failures gracefully with automatic retries, timeouts, and circuit breaker protection.

### Basic Configuration

```javascript
idempotency({
  store,
  resilience: {
    timeoutMs: 1000, // 1 second per operation, including all lookup attempts and delays
    maxRetries: 5, // Up to 5 lookup attempts for flaky networks
    errorThresholdPercentage: 30, // Trip circuit at 30% errors
    resetTimeoutMs: 60000 // 1 minute recovery time
  }
});
```

### Circuit Breaker Monitoring

Access the circuit breaker state to monitor health:

```javascript
const middleware = idempotency({ store });

// Check if currently open
if (middleware.circuit.opened) {
  console.warn("Circuit breaker is open - store may be down");
}

// Read the counts and latencies
console.log(middleware.circuit.stats.failures);
```

The `circuit` property has these members:

| Member     | Type      | Description                                                    |
| ---------- | --------- | -------------------------------------------------------------- |
| `closed`   | `boolean` | The circuit permits all store operations                       |
| `opened`   | `boolean` | The circuit rejects all store operations                       |
| `halfOpen` | `boolean` | The circuit permits one store operation, to test for recovery  |
| `stats`    | `object`  | Counts and latencies in the current statistical window         |
| `status`   | `object`  | The statistical window. This object does not contain the state |

To get a notification when the state changes, use `on`, `once` and `off` with the `open`, `close` and `halfOpen` events:

```javascript
middleware.circuit.on("open", () => {
  console.warn("Circuit breaker opened - store may be down");
});
```

### Failure Behavior

When the circuit breaker is open or all attempts fail:

- Requests return HTTP 503 with the problem type [Store unavailable](/problems#store-unavailable)
- Your application can continue serving read-only operations
- The circuit tests recovery automatically after `resetTimeoutMs`

The middleware logs the cause with `console.error`. The response does not contain it. For example:

```text
Idempotency store lookup failed: Error: connect ECONNREFUSED 127.0.0.1:5432
```

- If the operation timed out, the log contains the timeout error. If an attempt failed before the timeout, its error is the `cause` of the timeout error. The middleware does not log an error that arrives after the timeout.
- For each operation (`lookup` and `startProcessing`), the middleware logs the same cause again only after a successful call or a different cause.
- The middleware does not log a request that the open circuit rejects.
- If the PostgreSQL, MySQL or Bun SQL store cannot set up its table, the store logs the cause. The entry starts with `Failed to set up the idempotency`. The middleware does not log the same error again.
- The log contains only the message, the stack, the `code`, the `errno` and the `cause` of an error. With Bun, the `errno` of a PostgreSQL error is the PostgreSQL error code, for example `42P01`. Database clients can add other fields that contain secrets. For example, `ioredis` adds the arguments of the failed command, which can include the password.

## Complete Examples

### Basic Configuration

```javascript
import { idempotency } from "@idempot/express-middleware";
import { SqliteIdempotencyStore } from "@idempot/sqlite-store";

const store = new SqliteIdempotencyStore({ path: "./idempotency.db" });

app.post("/orders", idempotency({ store }), async (req, res) => {
  const order = await createOrder(req.body);
  res.status(201).json(order);
});
```

### High-Volume API

```javascript
import { idempotency } from "@idempot/hono-middleware";
import { RedisIdempotencyStore } from "@idempot/redis-store";
import Redis from "ioredis";

const redis = new Redis({ host: "redis.internal" });
const store = new RedisIdempotencyStore({ client: redis });

app.post(
  "/webhooks",
  idempotency({
    store,
    ttlMs: 60 * 60 * 1000, // 1 hour - webhooks retry quickly
    resilience: {
      timeoutMs: 200, // Fast timeout for high throughput
      maxRetries: 2 // At most 2 lookup attempts, fail fast
    }
  }),
  async (c) => {
    await processWebhook(await c.req.json());
    return c.json({ received: true });
  }
);
```

### Financial Operations

```javascript
import { idempotency } from "@idempot/fastify-middleware";
import { PostgresIdempotencyStore } from "@idempot/postgres-store";

const store = new PostgresIdempotencyStore({
  host: "postgres.internal",
  database: "payments"
});

fastify.post(
  "/payments",
  {
    preHandler: idempotency({
      store,
      ttlMs: 7 * 24 * 60 * 60 * 1000, // 7 days
      excludeFields: ["timestamp", "$.audit.clientTimestamp"],
      resilience: {
        timeoutMs: 2000, // Allow slower database operations
        maxRetries: 5, // Up to 5 lookup attempts for critical operations
        resetTimeoutMs: 60000 // 1 minute recovery window
      }
    })
  },
  async (request, reply) => {
    const payment = await processPayment(request.body);
    return payment;
  }
);
```

## Retry-After

If a request with the same key and payload is still in progress, the client gets a `409` response. The `Retry-After` header of this response tells the client how many seconds to wait before it retries.

The middleware cannot know how long the first request takes, so the value is a hint. Set `retryAfterMs` to the usual duration of your operation. The header contains whole seconds, so the middleware rounds the value up:

```javascript
idempotency({ store, retryAfterMs: 5000 }); // Retry-After: 5
```

To send the response without the header, set `retryAfterMs` to `false`. Other error responses do not have the header.

The Idempotency-Key draft does not define `Retry-After` for this response. The header is an addition of this library.

## Custom Error Response Format

By default, error responses follow [RFC 9457](https://datatracker.ietf.org/doc/html/rfc9457) (Problem Details for HTTP APIs). Use `errorFormatter` to make idempotency error responses match your API's existing error structure.

```javascript
idempotency({
  store,
  errorFormatter: (problem) => ({
    error: problem.title,
    message: problem.detail,
    code: problem.status,
    requestId: problem.instance,
    docs: problem.type
  })
});
```

The function receives the full RFC 9457 problem object with these fields:

| Field             | Type      | Description                                            |
| ----------------- | --------- | ------------------------------------------------------ |
| `type`            | `string`  | URI identifying the error type                         |
| `title`           | `string`  | Short, human-readable summary                          |
| `detail`          | `string`  | Detailed explanation of what happened                  |
| `status`          | `number`  | HTTP status code                                       |
| `instance`        | `string`  | Unique identifier for this error occurrence            |
| `retryable`       | `boolean` | Whether retrying the request might succeed             |
| `idempotency_key` | `string`  | The idempotency key from the request (when applicable) |

**Important:** `errorFormatter` only transforms JSON responses. When a client requests `text/markdown`, the response continues to use the raw RFC 9457 fields so the YAML frontmatter stays meaningful. When `errorFormatter` is present, JSON responses use `application/json` instead of `application/problem+json`.

The function must be synchronous and return a value that JSON can contain. If it throws, is `async`, or returns `undefined` or a `Response`, the middleware logs the error and sends the RFC 9457 response. The function cannot change the HTTP status. A string becomes a JSON string, so do not serialize the body yourself.

**Spec compliance:** the [Idempotency-Key draft](https://datatracker.ietf.org/doc/html/draft-ietf-httpapi-idempotency-key-header-07#section-2.7) says that the body of a `400` or `422` response SHOULD contain a link to documentation. That link is in `problem.type`. Keep it in your format, as the example does with `docs`. A format without the link departs from the draft. The library permits this, because an application can need its own error format.

## Choosing a Storage Backend

Use your existing database for idempotency when possible. For high-volume systems or shared backends, use Redis.

**Important:** Idempotency requires _persistent_ storage. Without persistence, the system risks accepting duplicates.

- **Redis**: Enable `AOF` (and `RDB`) for persistence. See [Redis persistence](https://redis.io/docs/latest/operate/oss_and_stack/management/persistence/).
- **SQLite**: Persist the database between deployments. Use [Litestream](https://litestream.io).

## Runtime Compatibility

All configuration options work across Node.js and Bun runtimes.

| Runtime | All Options Supported |
| ------- | --------------------- |
| Node.js | ✅                    |
| Bun     | ✅                    |
