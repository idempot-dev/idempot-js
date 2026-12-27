# @idempot/bun-handler

Bun.serve handler wrapper for idempotency.

## Installation

```bash
npm install @idempot/bun-handler
```

### Available Stores

Choose a storage backend that fits your infrastructure:

- `@idempot/bun-sql-store` - SQLite, PostgreSQL and MySQL. SQLite is great for development and single-node deployments
- `@idempot/redis-store`
- `@idempot/postgres-store`
- `@idempot/mysql-store`

`@idempot/sqlite-store` does not run on Bun, because [Bun does not support `better-sqlite3`](https://github.com/oven-sh/bun/issues/4290).

## Usage

```javascript
import { idempotency } from "@idempot/bun-handler";
import { BunSqlIdempotencyStore } from "@idempot/bun-sql-store";

const store = new BunSqlIdempotencyStore("sqlite://:memory:");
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

The handler gets the request and the server from Bun without changes, so `req.params`, `req.cookies` and `server.requestIP(req)` work as usual.

If the handler throws an error, the wrapper does not save a response. Retries with the same key get a `409` until the lock time ends, by default after 15 minutes. The next retry then runs the handler again. See [Errors in the Handler](https://js.idempot.dev/frameworks/bun#errors-in-the-handler).

## TypeScript Support

This library ships with TypeScript type definitions. No additional configuration needed.

```typescript
import { idempotency } from "@idempot/bun-handler";
import { BunSqlIdempotencyStore } from "@idempot/bun-sql-store";

const store = new BunSqlIdempotencyStore("sqlite://:memory:");
const withIdempotency = idempotency({ store });
```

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

## License

BSD-3-Clause
