---
title: Sharing Middleware Across Endpoints - idempot-js
description: Learn how to reuse a single idempotency middleware instance across multiple API endpoints for consistent configuration and shared circuit breaker state.
---

# Sharing Middleware Across Endpoints

You can reuse the same idempotency middleware instance across multiple endpoints. This approach provides consistent configuration and shared circuit breaker monitoring across your API.

## Why Share Middleware?

**Consistent Configuration**: All endpoints use the same TTL, key validation, and resilience settings.

**Shared Circuit Breaker**: Monitor storage health from a single state object instead of multiple instances.

**Performance**: Create the middleware once, use it everywhere.

## How It Works

The middleware identifies an operation by its idempotency key and by a fingerprint of the request body. The fingerprint does not include the fields in `excludeFields`, the HTTP method or the path.

The middleware thus does not isolate endpoints from each other. This also applies to separate middleware instances that use the same store. After a `POST /orders` completes with key A, a `POST /payments` gives these results until the record expires:

| Key          | Body      | Result of `POST /payments`                                             |
| ------------ | --------- | ---------------------------------------------------------------------- |
| A            | Same      | Replay of the `/orders` response. The `/payments` handler does not run |
| A            | Different | `422` "Idempotency-Key is already used"                                |
| A new key, B | Same      | `409` "Fingerprint conflict"                                           |
| A new key, B | Different | The `/payments` handler runs                                           |

### Use a New Key for Each Operation

A client must make a new idempotency key for each operation, and use the same key again only to retry that operation. If a client uses the key of an order for a payment with the same body, the payment does not occur and the client gets no error.

### Give Each Endpoint a Different Body

A new key is not sufficient if two endpoints can get the same body, for example `{"amount": 100}`. The second request gets a `409`. To prevent this, add a field that identifies the operation to the body, for example `"operation": "payment"`. Do not add this field to `excludeFields`.

## Basic Pattern

Create the middleware once and apply it to multiple routes:

```javascript
import express from "express";
import { idempotency } from "@idempot/express-middleware";
import { PostgresIdempotencyStore } from "@idempot/postgres-store";

const app = express();
const store = new PostgresIdempotencyStore({
  connectionString: process.env.DATABASE_URL
});

// The body parser must come before the idempotency middleware
app.use(express.json());

// Create ONE middleware instance
const idempotencyMiddleware = idempotency({
  store,
  required: true,
  ttlMs: 24 * 60 * 60 * 1000 // 24 hours
});

// Apply to multiple endpoints
app.post("/orders", idempotencyMiddleware, createOrderHandler);
app.post("/payments", idempotencyMiddleware, processPaymentHandler);
app.post("/transfers", idempotencyMiddleware, createTransferHandler);

// Monitor circuit breaker from the shared instance
app.get("/health", (req, res) => {
  const { opened, halfOpen } = idempotencyMiddleware.circuit;
  res.json({
    status: "healthy",
    circuit: opened ? "open" : halfOpen ? "half-open" : "closed"
  });
});
```

## Circuit Breaker State

When you share a middleware instance, the circuit breaker state is shared across all endpoints:

```javascript
const middleware = idempotency({ store });

// All endpoints share this circuit state
app.post("/orders", middleware, handler);
app.post("/payments", middleware, handler);

// Check if storage is healthy
console.log(middleware.circuit.opened); // true while the circuit rejects store operations
```

This is usually what you want—if PostgreSQL goes down, you want all endpoints to know about it and respond with 503 Service Unavailable.

## When to Create Separate Instances

Create separate middleware instances when endpoints need different configurations:

```javascript
// Short TTL for webhooks (retries happen quickly)
const webhookIdempotency = idempotency({
  store,
  ttlMs: 60 * 60 * 1000 // 1 hour
});

// Long TTL for financial operations
const paymentIdempotency = idempotency({
  store,
  ttlMs: 7 * 24 * 60 * 60 * 1000 // 7 days
});

app.post("/webhooks", webhookIdempotency, handleWebhook);
app.post("/payments", paymentIdempotency, processPayment);
```

## Complete Example

See [`examples/express-postgres-multi-endpoint.js`](https://github.com/idempot-dev/idempot-js/blob/main/examples/express-postgres-multi-endpoint.js) for a runnable Express application that demonstrates:

- Single middleware instance protecting `/orders`, `/payments`, and `/transfers`
- PostgreSQL storage with automatic table creation
- Circuit breaker monitoring via `/health` endpoint
- Curl commands to test idempotency across different endpoints

Run it with:

```bash
# Set up PostgreSQL (creates table automatically)
export DATABASE_URL="postgres://user:pass@localhost:5432/mydb"

# Run the example
node examples/express-postgres-multi-endpoint.js
```

## Framework-Specific Notes

### Express

Express middleware can be reused directly. Add the body parser [before the middleware](/frameworks/express#middleware-order):

```javascript
const middleware = idempotency({ store });

app.use(express.json());

app.post("/a", middleware, handlerA);
app.post("/b", middleware, handlerB);
```

### Fastify

Fastify's plugin system works with shared middleware. Use it [as a `preHandler` hook](/frameworks/fastify#hook-order):

```javascript
const middleware = idempotency({ store });

fastify.post("/a", { preHandler: middleware }, handlerA);
fastify.post("/b", { preHandler: middleware }, handlerB);
```

### Hono

Hono middleware can be shared the same way:

```javascript
const middleware = idempotency({ store });

app.post("/a", middleware, handlerA);
app.post("/b", middleware, handlerB);
```

## Key Takeaway

Share one middleware instance when endpoints need the same configuration and circuit breaker. The middleware does not isolate the endpoints: clients must use a new key for each operation, and endpoints that can get the same body need a field that identifies the operation.
