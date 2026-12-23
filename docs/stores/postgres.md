---
title: PostgreSQL Store - idempot-js
description: PostgreSQL-backed storage for idempotency middleware. Persistent storage with automatic schema creation. Uses TEXT for response headers.
---

# PostgreSQL Store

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

If the database user does not have the privileges to create the schema, the table or the indexes, create them before you start the application. The store then uses them. All operations fail until the schema and the table exist.

## API

### `new PostgresIdempotencyStore(options)`

**Options:**

- `pool`: PostgreSQL connection pool (from `pg` package)
- `connection`: Object with `pg.Pool` options for the pool that the store creates when you do not set `pool`. You can also set these options at the top level. If an option is in both places, the top-level value applies. `connectionString` overrides separate fields, for example `host`, also when it is in `connection`.
- `connectionTimeoutMillis`: Time limit in milliseconds to get a connection from the pool that the store creates (default: `5000`). The limit also applies to the wait for a free connection. Use `0` for no limit.

### `store.lookup(key, fingerprint)`

Look up an idempotency record. Returns `{byKey, byFingerprint}`.

### `store.startProcessing(key, fingerprint, ttlMs)`

Mark a request as being processed.

### `store.complete(key, response)`

Mark a request as complete.

### `store.close()`

Close the connection pool.
