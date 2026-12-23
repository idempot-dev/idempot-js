# Bun SQL Store

A storage backend for idempotency that supports SQLite, PostgreSQL, and MySQL via Bun's native SQL API.

## Installation

```bash
bun add @idempot/bun-sql-store
```

## Usage

```javascript
import { BunSqlIdempotencyStore } from "@idempot/bun-sql-store";

// SQLite (in-memory)
const store = new BunSqlIdempotencyStore("sqlite://:memory:");
// or: new BunSqlIdempotencyStore(":memory:");

// PostgreSQL
const pgStore = new BunSqlIdempotencyStore(
  "postgres://user:pass@localhost:5432/db"
);

// MySQL
const mysqlStore = new BunSqlIdempotencyStore(
  "mysql://user:pass@localhost:3306/db"
);
```

## Connection String Formats

| Database   | Examples                                                             |
| ---------- | -------------------------------------------------------------------- |
| SQLite     | `:memory:`, `sqlite://:memory:`, `sqlite://app.db`, `file://data.db` |
| PostgreSQL | `postgres://user:pass@localhost:5432/db`                             |
| MySQL      | `mysql://user:pass@localhost:3306/db`, `mysql2://...`                |

> **MySQL on Bun >= 1.4:** Bun's MySQL client refuses the `caching_sha2_password` RSA public-key handshake over insecure connections by default. Either pass `allowPublicKeyRetrieval: true` in the store options, or enable TLS on the connection. Bun <= 1.3 and TLS connections are unaffected.

## Database privileges

On PostgreSQL and MySQL, the store creates the `idempotency_records` table and its indexes, `idx_fingerprint` and `idx_expires_at`, if they do not exist.

If the database user does not have the privileges to create them, run the store one time as a user that has them. Then make sure that both indexes exist: on PostgreSQL, an open write transaction can prevent their creation, and the store works without them, but slower. If an index is missing, start the store again as that user. After that, the store needs only `SELECT`, `INSERT`, `UPDATE` and `DELETE` on the table. On PostgreSQL, it also needs `USAGE` on the schema, and the two users must use the same schema.

On PostgreSQL, the store blocks writes to the table while it creates a missing index. If the table is large, create the missing index before you start the store:

```sql
CREATE INDEX CONCURRENTLY idx_fingerprint ON idempotency_records (fingerprint);
CREATE INDEX CONCURRENTLY idx_expires_at ON idempotency_records (expires_at);
```

Run each command separately, outside a transaction, in the schema that the store uses. If a command fails or stops before it is complete, it can leave an invalid index, which the store does not repair. Remove that index with `DROP INDEX CONCURRENTLY`, then run the command again.

## API

### `new BunSqlIdempotencyStore(connectionString, options?)`

Creates a new store instance.

- `connectionString`: Database connection string or path (default: `sqlite://idempotency.db`)
- `options.lazy`: Don't create connection until first query (default: `false`)

### `store.lookup(key, fingerprint)`

Look up an idempotency record by key and fingerprint. Returns `{byKey, byFingerprint}`.

### `store.startProcessing(key, fingerprint, ttlMs)`

Mark a request as being processed. Creates a new record with status `'processing'`.

### `store.complete(key, response)`

Mark a request as complete with its response data. Updates the record with status `'complete'`.

### `store.close()`

Close the database connection. Call this on shutdown.

## Example with Hono

```javascript
import { Hono } from "hono";
import { idempotency } from "@idempot/hono";
import { BunSqlIdempotencyStore } from "@idempot/bun-sql-store";

const app = new Hono();
const store = new BunSqlIdempotencyStore("sqlite://:memory:");

app.post("/orders", idempotency({ store }), async (c) => {
  const body = await c.req.json();
  return c.json({ id: crypto.randomUUID(), ...body }, 201);
});

export default {
  port: 3000,
  fetch: app.fetch
};
```

## Requirements

- Bun runtime (uses `bun:sqlite` and `bun` package for SQL)

## TypeScript Support

This library uses JavaScript with JSDoc comments for type information. Enable `allowJs` in your TypeScript configuration to use these types directly—no separate .d.ts files needed.

To use this library in a TypeScript project:

1. Add these settings to your `tsconfig.json`:

   ```json
   {
     "allowJs": true,
     "checkJs": true
   }
   ```

2. Import the library as you normally would:

   ```typescript
   import { BunSqlIdempotencyStore } from "@idempot/bun-sql-store";
   ```

3. JSDoc comments provide full type safety: parameter types, return types, and detailed documentation in your IDE.

This approach simplifies maintenance while giving TypeScript users an excellent developer experience.

## License

BSD-3-Clause
