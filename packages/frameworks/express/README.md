# @idempot/express-middleware

Express middleware for idempotency.

## Installation

```bash
npm install @idempot/express-middleware
```

### Available Stores

Choose a storage backend that fits your infrastructure:

- `@idempot/sqlite-store` - great for development and single-node deployments
- `@idempot/redis-store`
- `@idempot/postgres-store`
- `@idempot/mysql-store`
- `@idempot/bun-sql-store` - Bun runtime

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

Add the body parser before `idempotency()`. If you do not, the middleware cannot see the request body, and a different body with the same key gets a replay. See [middleware order](https://js.idempot.dev/frameworks/express#middleware-order).

## API

### `idempotency(options)`

Creates Express middleware for idempotency.

The `store` option is required. For the other options and their defaults, see the [configuration guide](https://js.idempot.dev/guide/configuration).

**Returns:** Express middleware function with `circuit` property for monitoring.

## TypeScript Support

This package ships a `.d.ts` declaration file generated from the JSDoc-annotated source. TypeScript picks it up automatically via the `types` field in `package.json`.

```typescript
import { idempotency } from "@idempot/express-middleware";
```

## License

BSD-3-Clause
