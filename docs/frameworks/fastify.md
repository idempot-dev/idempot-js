---
title: Fastify Plugin - idempot-js
description: Add IETF-compliant idempotency to Fastify applications using preHandler hooks. Supports Redis, PostgreSQL, MySQL, and SQLite storage backends.
---

# Fastify

## Installation

```bash
npm install @idempot/fastify-middleware @idempot/sqlite-store
```

## Usage

```javascript
import Fastify from "fastify";
import { idempotency } from "@idempot/fastify-middleware";
import { SqliteIdempotencyStore } from "@idempot/sqlite-store";

const fastify = Fastify();
const store = new SqliteIdempotencyStore({ path: ":memory:" });

fastify.post(
  "/orders",
  { preHandler: idempotency({ store }) },
  async (request, reply) => {
    const orderId = crypto.randomUUID();
    return { id: orderId, ...request.body };
  }
);

fastify.listen({ port: 3000 });
```

## Hook order

Add the middleware as a `preHandler` hook. Do not add it as an `onRequest` or `preParsing` hook. The middleware makes the request fingerprint from `request.body`, and Fastify sets `request.body` only after these two hooks.

If you use one of these hooks, the middleware logs a warning for the first request with a body that no parser read. It does not refuse the request. All requests then get the fingerprint of an empty body:

- If a client sends the same key with a different body, it gets a replay of the first response. The correct response is a `422`.
- If a client sends a new key with a different body, it gets a `409` "Fingerprint conflict".

The same problem occurs in a `preHandler` hook if you use `@fastify/multipart` with its default options, because it does not set `request.body`. Register it with [`attachFieldsToBody: "keyValues"` or `attachFieldsToBody: true`](https://github.com/fastify/fastify-multipart#parse-all-fields-and-assign-them-to-the-body). The fingerprint then includes the fields and the files. With `true`, it also includes the name and the MIME type of each file.

If you use the `onFile` option, the fingerprint does not include the content of a file, unless `onFile` sets `part.value`. To prevent a replay for a different file, set `part.value` to a hash of the content.

To accept binary bodies, add a [content type parser](https://fastify.dev/docs/latest/Reference/ContentTypeParser/) with `parseAs: "buffer"`:

```javascript
fastify.addContentTypeParser(
  "application/octet-stream",
  { parseAs: "buffer" },
  (request, body, done) => done(null, body)
);
```

Do not use `parseAs: "string"` for binary bodies. A conversion to text replaces all bytes that are not valid UTF-8. Different bodies can then get the same fingerprint, and the middleware does not log a warning.

The middleware does not support a parser that gives the raw stream as the body. These requests fail with a `500`, and the handler does not run.

## Errors in the handler

If the handler throws an `Error`, the middleware saves the error response of Fastify and replays it for retries with the same key. The handler does not run again until the record expires, by default after 24 hours. See [Errors in the handler](../guide/configuration.md#errors-in-the-handler).

## Rewritten URLs

If `rewriteUrl` maps `/v1/orders` and `/v2/orders` to one route, they are two operations, because the middleware uses `request.originalUrl`. In these cases, that property is missing or contains the result of `rewriteUrl`, so the two URLs share an operation:

- Fastify before 4.19.0.
- An application that uses `@fastify/middie` or `@fastify/express`. Read the property in a hook before you register the plugin. Fastify then keeps the first value:

```javascript
app.addHook("onRequest", async (request) => {
  request.originalUrl;
});
await app.register(middie);
```

## API

### `idempotency(options)`

Creates Fastify preHandler hook for idempotency.

**Options:**

- `store` (required): Storage backend implementing `IdempotencyStore`
- `required`: Whether idempotency key is required (default: `true`)
- `ttlMs`: Time in milliseconds that a saved response is available for replay (default: `86400000`, 24 hours)
- `lockTtlMs`: Time in milliseconds that a request in progress holds its key (default: `900000`, 15 minutes). See [Lock time](../guide/configuration.md#lock-time)
- `excludeFields`: Fields to exclude from fingerprint calculation
- `scope`: Function that gets the Fastify request and returns its user, so that users do not share keys. See [Separate users](../guide/configuration.md#separate-users)
- `resilience`: Circuit breaker and retry options
- `retryAfterMs`: Wait time in the `Retry-After` header for a request in progress, or `false` for no header (default: `1000`)
- `errorFormatter`: Function to transform RFC 9457 problem details into a custom error response body

**Returns:** Fastify preHandler hook function with `circuit` property for monitoring.
