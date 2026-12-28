---
title: Hono Middleware - idempot-js
description: Add IETF-compliant idempotency to Hono applications. Works on Node.js and Bun runtimes with multiple storage backends.
---

# Hono

## Installation

```bash
npm install @idempot/hono-middleware @idempot/sqlite-store
```

## Usage

```javascript
import { Hono } from "hono";
import { idempotency } from "@idempot/hono-middleware";
import { SqliteIdempotencyStore } from "@idempot/sqlite-store";

const app = new Hono();
const store = new SqliteIdempotencyStore({ path: ":memory:" });

app.post("/orders", idempotency({ store }), async (c) => {
  const orderId = crypto.randomUUID();
  return c.json({ id: orderId, ...(await c.req.json()) }, 201);
});

export default app;
```

## Errors in the handler

If the handler throws an `Error`, the middleware saves the error response of Hono and replays it for retries with the same key. The handler does not run again until the record expires, by default after 24 hours. See [Errors in the handler](../guide/configuration.md#errors-in-the-handler).

## Mounted applications

With `app.route()`, each prefix has its own operations. With `app.mount()` of Hono 4, Hono removes the prefix from the URL before the inner application gets it. If you mount one application at `/v1` and at `/v2`, a request to `/v2/orders` can thus get the response of `/v1/orders`. To prevent this, use `app.route()`, or add the middleware to the outer application, which gets the full URL. The outer application needs `@idempot/hono-middleware` 2.0.1 or later: with earlier versions, the inner application does not get the request body.

If you add the middleware to the outer application, do not read the body with `c.req` in a middleware that runs before it. If you do, an application that you add with `app.mount()` does not get the body.

## API

### `idempotency(options)`

Creates Hono middleware for idempotency.

**Options:**

- `store` (required): Storage backend implementing `IdempotencyStore`
- `required`: Whether idempotency key is required (default: `true`)
- `ttlMs`: Time in milliseconds that a saved response is available for replay (default: `86400000`, 24 hours)
- `lockTtlMs`: Time in milliseconds that a request in progress holds its key (default: `900000`, 15 minutes). See [Lock time](../guide/configuration.md#lock-time)
- `excludeFields`: Fields to exclude from fingerprint calculation
- `scope`: Function that gets the Hono context and returns its user, so that users do not share keys. See [Separate users](../guide/configuration.md#separate-users)
- `resilience`: Circuit breaker and retry options
- `retryAfterMs`: Wait time in the `Retry-After` header for a request in progress, or `false` for no header (default: `1000`)
- `errorFormatter`: Function to transform RFC 9457 problem details into a custom error response body

**Returns:** Hono middleware function with `circuit` property for monitoring.
