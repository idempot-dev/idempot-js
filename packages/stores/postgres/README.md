# @idempot/postgres-store

PostgreSQL storage backend for idempotency.

## Installation

```bash
npm install @idempot/postgres-store pg
```

## Usage

```javascript
import { PostgresIdempotencyStore } from "@idempot/postgres-store";
import { Pool } from "pg";

const pool = new Pool({
  host: "localhost",
  database: "myapp",
  user: "postgres",
  password: "postgres",
  // Without this limit, queries can wait for a connection indefinitely
  connectionTimeoutMillis: 5000
});

// Without this listener, a lost idle connection ends the process
pool.on("error", (error) => console.error("PostgreSQL pool error:", error));

const store = new PostgresIdempotencyStore({ pool });

// Close on shutdown
process.on("SIGINT", async () => {
  await store.close();
  process.exit(0);
});
```

## Schema

The store creates a table named `idempotency_records` with:

- `key` (TEXT, PRIMARY KEY)
- `fingerprint` (TEXT, indexed)
- `status` (TEXT: 'processing' or 'complete')
- `response_status` (INTEGER)
- `response_headers` (TEXT)
- `response_body` (TEXT)
- `expires_at` (BIGINT, Unix time in milliseconds, indexed)

The `key` column contains a hash of the method, the path, the user and the idempotency key. You cannot find a record by the key that the client sent. See [Upgrade to records for each route](https://js.idempot.dev/guide/configuration#upgrade-to-records-for-each-route).

The store creates the schema, the table and the indexes if they do not exist. Operations wait until the table exists, for at most 5 seconds, and then fail. If the wait is longer than the store timeout of the middleware (500 ms by default), the middleware responds with 503. After a failure, the next operation starts the setup again. The store works without the indexes, and it logs the names of the missing indexes at startup. Without them, each lookup reads the full table. On a large table, a lookup can then also take longer than the store timeout.

If the database user does not have the privileges to create them, create them before you start the application. Use these names, because the store looks for them. If you set the `schema` option, replace `public` with that schema:

```sql
CREATE TABLE public.idempotency_records (
  key TEXT PRIMARY KEY,
  fingerprint TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('processing', 'complete')),
  response_status INTEGER,
  response_headers TEXT,
  response_body TEXT,
  expires_at BIGINT NOT NULL
);
CREATE INDEX idx_fingerprint ON public.idempotency_records (fingerprint);
CREATE INDEX idx_expires_at ON public.idempotency_records (expires_at);
```

The user then needs `USAGE` on the schema, and `SELECT`, `INSERT`, `UPDATE` and `DELETE` on the table.

While PostgreSQL creates an index, it blocks writes to the table, and each lookup is also a write. If an index is missing on a large table, create it with `CREATE INDEX CONCURRENTLY` before you start the application. If that command fails, it can leave an invalid index, which the store does not repair. Remove it with `DROP INDEX CONCURRENTLY`, then run the command again.

## API

### `new PostgresIdempotencyStore(options)`

Creates a new PostgreSQL store.

**Options:**

- `schema`: PostgreSQL schema for the idempotency table (default: `"public"`).
- `preparedPoolSize`: Dedicated prepared-statement clients for lookups (default: `2`). Use `0` to use `pool.query` instead. A user-provided pool always uses `pool.query`.

- `pool`: PostgreSQL connection pool (from `pg` package)
- `connection`: Object with `pg.Pool` options for the pool that the store creates when you do not set `pool`. You can also set these options at the top level. If an option is in both places, the top-level value applies. `connectionString` overrides separate fields, for example `host`, also when it is in `connection`.
- `connectionTimeoutMillis`: Time limit in milliseconds to get a connection from the pool that the store creates (default: `5000`). The limit also applies to the wait for a free connection. Use `0` for no limit.

### `store.lookup(key, fingerprint)`

Look up an idempotency record by key and fingerprint. Returns `{byKey, byFingerprint}`.

### `store.startProcessing(key, fingerprint, ttlMs, { lockTtlMs })`

Mark a request as being processed. Creates a new record with status `'processing'`, which holds the key for `lockTtlMs`. Without the last argument, the record holds the key for `ttlMs`. Returns a claim to give to `complete`.

### `store.complete(key, response, { claim, ttlMs })`

Mark a request as complete with its response data. Updates the record with status `'complete'`, which is available for `ttlMs` from this call. If another request claimed the key, or if the lock time ended and a lookup removed the record, rejects with `IdempotencyClaimLostError`. Without the last argument, the record keeps its expiry time and the store does not compare the claim.

### `store.close()`

Close the connection pool, also if you supplied it with the `pool` option.

## TypeScript Support

This package ships a `.d.ts` declaration file generated from the JSDoc-annotated source. TypeScript picks it up automatically via the `types` field in `package.json`.

```typescript
import { PostgresIdempotencyStore } from "@idempot/postgres-store";
```

## License

BSD-3-Clause
