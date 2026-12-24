# @idempot/bun-handler

Bun.serve handler wrapper for idempotency.

## Installation

```bash
npm install @idempot/bun-handler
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
import { idempotency } from "@idempot/bun-handler";
import { SqliteIdempotencyStore } from "@idempot/sqlite-store";

const store = new SqliteIdempotencyStore({ path: ":memory:" });
const withIdempotency = idempotency({ store });

Bun.serve({
  routes: {
    "/orders": withIdempotency(async (req) => {
      const orderId = crypto.randomUUID();
      const body = await req.json();
      return Response.json({ id: orderId, ...body }, { status: 201 });
    })
  }
});
```

## API

### `idempotency(options)`

Creates a handler wrapper for idempotency.

The `store` option is required. For the other options and their defaults, see the [configuration guide](https://js.idempot.dev/guide/configuration).

**Returns:** A wrapper function that accepts a `Request => Response` handler. The wrapper has a `circuit` property for monitoring.

## TypeScript Support

This library ships with TypeScript type definitions. No additional configuration needed.

```typescript
import { idempotency } from "@idempot/bun-handler";
import { SqliteIdempotencyStore } from "@idempot/sqlite-store";

const store = new SqliteIdempotencyStore({ path: ":memory:" });
const withIdempotency = idempotency({ store });
```

## License

BSD-3-Clause
