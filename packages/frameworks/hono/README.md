# @idempot/hono-middleware

Hono middleware for idempotency.

## Installation

```bash
npm install @idempot/hono-middleware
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

## API

### `idempotency(options)`

Creates Hono middleware for idempotency.

The `store` option is required. For the other options and their defaults, see the [configuration guide](https://js.idempot.dev/guide/configuration).

**Returns:** Hono middleware function with `circuit` property for monitoring.

## TypeScript Support

This package ships a `.d.ts` declaration file generated from the JSDoc-annotated source. TypeScript picks it up automatically via the `types` field in `package.json`.

```typescript
import { idempotency } from "@idempot/hono-middleware";
```

## License

BSD-3-Clause
