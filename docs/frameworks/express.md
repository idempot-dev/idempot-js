---
title: Express Middleware - idempot-js
description: Add IETF-compliant idempotency to Express applications. Simple middleware integration with Redis, PostgreSQL, MySQL, or SQLite storage backends.
---

# Express

## Installation

```bash
npm install @idempot/express-middleware @idempot/sqlite-store
```

## Usage

```javascript
import express from "express";
import { idempotency } from "@idempot/express-middleware";
import { SqliteIdempotencyStore } from "@idempot/sqlite-store";

const app = express();
const store = new SqliteIdempotencyStore({ path: ":memory:" });

app.use(express.json());

app.post("/orders", idempotency({ store }), async (req, res) => {
  const orderId = crypto.randomUUID();
  res.status(201).json({ id: orderId, ...req.body });
});

app.listen(3000);
```

## Middleware order

Add the body parser, for example `express.json()`, before `idempotency()`. The middleware makes the request fingerprint from `req.body`, and `req.body` is empty until a body parser reads the request.

If the order is wrong, the middleware logs a warning for the first request with a body that no parser read. It does not refuse the request. All requests then get the fingerprint of an empty body:

- If a client sends the same key with a different body, it gets a replay of the first response. The correct response is a `422`.
- If a client sends a new key with a different body, it gets a `409` "Fingerprint conflict".

The same problem occurs if no parser accepts the content type of the request. By default, `express.json()` reads only `application/json`. Add a parser for each content type that your endpoints accept.

Parse binary bodies with [`express.raw()`](https://expressjs.com/en/5x/api/express/#expressraw), not with `express.text()`. A conversion to text replaces all bytes that are not valid in the character set. Different bodies can then get the same fingerprint, and the middleware does not log a warning.

The fingerprint does not include uploaded files that a parser keeps outside `req.body`. For example, [multer](https://github.com/expressjs/multer#usage) puts them in `req.file` or `req.files`. If only the file is different, the client gets a replay. To prevent this, add a hash of each file to `req.body` after the parser and before `idempotency()`.

## Errors in the handler

If the handler throws an `Error`, the middleware saves the error response of Express and replays it for retries with the same key. The handler does not run again until the record expires, by default after 24 hours. See [Errors in the handler](../guide/configuration.md#errors-in-the-handler).

Express 4 does not catch an error from an `async` handler. The client gets no response, the middleware saves nothing, and Node.js stops the process by default. In Express 4, catch the error and give it to `next(error)`. The middleware then saves the error response.

## API

### `idempotency(options)`

Creates Express middleware for idempotency.

**Options:**

- `store` (required): Storage backend implementing `IdempotencyStore`
- `required`: Whether idempotency key is required (default: `true`)
- `ttlMs`: Time in milliseconds that a saved response is available for replay (default: `86400000`, 24 hours)
- `lockTtlMs`: Time in milliseconds that a request in progress holds its key (default: `900000`, 15 minutes). See [Lock time](../guide/configuration.md#lock-time)
- `excludeFields`: Fields to exclude from fingerprint calculation
- `scope`: Function that gets the Express request and returns its user, so that users do not share keys. See [Separate users](../guide/configuration.md#separate-users)
- `resilience`: Circuit breaker and retry options
- `retryAfterMs`: Wait time in the `Retry-After` header for a request in progress, or `false` for no header (default: `1000`)
- `errorFormatter`: Function to transform RFC 9457 problem details into a custom error response body

**Returns:** Express middleware function with `circuit` property for monitoring.
