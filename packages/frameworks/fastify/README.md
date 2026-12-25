# @idempot/fastify-middleware

Fastify middleware for idempotency.

## Installation

```bash
npm install @idempot/fastify-middleware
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

Add the middleware as a `preHandler` hook, not as an `onRequest` hook. In an `onRequest` hook, it cannot see the request body, and a different body with the same key gets a replay. See [hook order](https://js.idempot.dev/frameworks/fastify#hook-order).

## API

### `idempotency(options)`

Creates Fastify preHandler hook for idempotency.

The `store` option is required. For the other options and their defaults, see the [configuration guide](https://js.idempot.dev/guide/configuration).

**Returns:** Fastify preHandler hook function with `circuit` property for monitoring.

## TypeScript Support

This package ships a `.d.ts` declaration file generated from the JSDoc-annotated source. TypeScript picks it up automatically via the `types` field in `package.json`.

```typescript
import { idempotency } from "@idempot/fastify-middleware";
```

## License

BSD-3-Clause
