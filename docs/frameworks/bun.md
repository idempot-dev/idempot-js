---
title: Bun Handler - idempot-js
description: Add IETF-compliant idempotency to Bun.serve applications. Wraps native Request/Response handlers with Redis, PostgreSQL, MySQL, SQLite, or Bun SQL storage backends.
---

# Bun

## Installation

```bash
bun add @idempot/bun-handler @idempot/bun-sql-store
```

## Usage

```javascript
import { idempotency } from "@idempot/bun-handler";
import { BunSqlIdempotencyStore } from "@idempot/bun-sql-store";

const store = new BunSqlIdempotencyStore("sqlite://:memory:");
const withIdempotency = idempotency({ store });

Bun.serve({
  routes: {
    "/orders": withIdempotency(async (req) => {
      const body = await req.json();
      const orderId = crypto.randomUUID();
      return Response.json({ id: orderId, ...body }, { status: 201 });
    })
  }
});
```

Unlike Express/Fastify/Hono middleware, `idempotency()` returns a **handler wrapper** rather than a middleware function. Call it once per route to wrap the handler directly.

## API

### `idempotency(options)`

Creates a handler wrapper for idempotency enforcement.

**Options:**

- `store` (required): Storage backend implementing `IdempotencyStore`
- `required`: Whether idempotency key is required (default: `true`)
- `ttlMs`: Time in milliseconds that a saved response is available for replay (default: `86400000`, 24 hours)
- `lockTtlMs`: Time in milliseconds that a request in progress holds its key (default: `900000`, 15 minutes). See [Lock time](../guide/configuration.md#lock-time)
- `excludeFields`: Fields to exclude from fingerprint calculation
- `scope`: Function that gets the `Request` and returns its user, so that users do not share keys. See [Separate users](../guide/configuration.md#separate-users)
- `resilience`: Circuit breaker and retry options
- `retryAfterMs`: Wait time in the `Retry-After` header for a request in progress, or `false` for no header (default: `1000`)
- `errorFormatter`: Function to transform RFC 9457 problem details into a custom error response body

**Returns:** A function `(handler) => handler` that wraps a `Request => Response` handler. The returned wrapper function has a `circuit` property for circuit-breaker monitoring.

## Multiple Routes

Call `idempotency()` once and reuse the wrapper across routes:

```javascript
import { idempotency } from "@idempot/bun-handler";
import { BunSqlIdempotencyStore } from "@idempot/bun-sql-store";

const store = new BunSqlIdempotencyStore("sqlite://:memory:");
const withIdempotency = idempotency({ store });

Bun.serve({
  routes: {
    "/orders": withIdempotency(async (req) => {
      const body = await req.json();
      return Response.json(
        { id: crypto.randomUUID(), ...body },
        { status: 201 }
      );
    }),

    "/payments": withIdempotency(async (req) => {
      const body = await req.json();
      return Response.json(
        { id: crypto.randomUUID(), ...body },
        { status: 201 }
      );
    })
  }
});
```

## Route Parameters, Cookies and the Server

The handler gets the request and the server from Bun without changes, so `req.params`, `req.cookies` and `server.requestIP(req)` work as usual.

TypeScript does not infer the route parameters through the wrapper. Give the request a type:

```typescript
import type { BunRequest } from "bun";

Bun.serve({
  routes: {
    "/orders/:id": withIdempotency(async (req: BunRequest<"/orders/:id">) =>
      Response.json({ id: req.params.id })
    )
  }
});
```

## Errors in the Handler

If the handler throws an error, the wrapper does not save a response. Bun sends its error response to the client. Retries with the same key get a `409` until the [lock time](../guide/configuration.md#lock-time) ends, by default after 15 minutes. The next retry then runs the handler again.

To give retries the same error response, catch the error in the handler and return a response:

```javascript
Bun.serve({
  routes: {
    "/orders": withIdempotency(async (req) => {
      try {
        const order = await createOrder(await req.json());
        return Response.json(order, { status: 201 });
      } catch (error) {
        console.error(error);
        return Response.json({ error: "Order failed" }, { status: 500 });
      }
    })
  }
});
```

The wrapper saves this response and replays it. Until the record expires, the handler does not run again for the same key.

## Circuit Breaker

The wrapper exposes the underlying circuit breaker for monitoring:

```javascript
const withIdempotency = idempotency({ store });

console.log(withIdempotency.circuit.stats);
```
