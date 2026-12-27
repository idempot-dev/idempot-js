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

## API

### `idempotency(options)`

Creates Hono middleware for idempotency.

**Options:**

- `store` (required): Storage backend implementing `IdempotencyStore`
- `required`: Whether idempotency key is required (default: `true`)
- `ttlMs`: Time in milliseconds that a saved response is available for replay (default: `86400000`, 24 hours)
- `lockTtlMs`: Time in milliseconds that a request in progress holds its key (default: `900000`, 15 minutes). See [Lock time](../guide/configuration.md#lock-time)
- `excludeFields`: Fields to exclude from fingerprint calculation
- `resilience`: Circuit breaker and retry options
- `retryAfterMs`: Wait time in the `Retry-After` header for a request in progress, or `false` for no header (default: `1000`)
- `errorFormatter`: Function to transform RFC 9457 problem details into a custom error response body

**Returns:** Hono middleware function with `circuit` property for monitoring.
