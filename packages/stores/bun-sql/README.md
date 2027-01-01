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

| Database   | Examples                                                                           |
| ---------- | ---------------------------------------------------------------------------------- |
| PostgreSQL | `postgres://user:pass@localhost:5432/db`, `postgresql://...`                       |
| MySQL      | `mysql://user:pass@localhost:3306/db`, `mysql2://...`, `mariadb://...`             |
| SQLite     | `:memory:`, `sqlite://:memory:`, `sqlite://app.db`, `file://data.db`, `./data/app` |

The store selects PostgreSQL or MySQL only if the connection string starts with one of the schemes above, including `://`. It uses each other string as the path of a SQLite file.

The address of a server thus always needs a scheme. For example, the store does not connect to a server with `user:pass@localhost:5432/db` or `mysql:3306/db`. If a path has an `@` before its first `/`, the store logs a warning.

> **MySQL on Bun >= 1.4:** Bun refuses the `caching_sha2_password` RSA public-key handshake (the MySQL 8 default) over connections without TLS. Enable TLS and add `?sslmode=verify-full` to the connection string, so that Bun checks the certificate of the server. If the certificate comes from a private CA, pass the CA certificate in the store options with `tls: { ca }`. `tls: true` alone does not check the certificate. `allowPublicKeyRetrieval: true` in the store options also works, but lets anyone on the network path substitute their own key and recover the password. Bun <= 1.3 does this handshake by default, with the same risk.

## SQLite files with more than one process

If another process holds the write lock of the SQLite file, `lookup`, `startProcessing` and the constructor wait for at most 100 ms for the lock. They then fail with `SQLITE_BUSY`.

`complete` tries again for at most 5 seconds, and it does not block the event loop. After `resilience.timeoutMs`, the middleware logs `Failed to cache response` and continues, but the store can still save the response. If the lock stays for longer than 5 seconds, the response is lost. Retries then get a `409` until `lockTtlMs` ends, and the next retry runs the handler again.

The wait of 100 ms blocks the event loop, because `bun:sqlite` is synchronous. Concurrent operations wait one after another, so the waits add up. For example, 20 concurrent lookups can block all routes of the application for 2 seconds. The middleware can then report a store timeout and not `SQLITE_BUSY`.

Keep the write transactions of other processes short. If they are frequently longer than 100 ms, use PostgreSQL or MySQL.

You can set a different limit after you create the store. A higher limit also blocks the event loop for longer:

```javascript
const store = new BunSqlIdempotencyStore("sqlite://app.db");
store.db.run("PRAGMA busy_timeout = 250");
```

If you increase the limit, also increase `resilience.timeoutMs` of the middleware. A lookup has three attempts by default, with a delay of 100 ms between them. For a limit of 250 ms, set `timeoutMs` to more than 950 ms. Otherwise, a blocked lookup reaches the store timeout before its last attempt ends.

## Schema setup

On PostgreSQL and MySQL, the first operation creates the `idempotency_records` table if it does not exist. Operations wait for this setup, for at most 5 seconds. If the setup fails, the store logs the cause, and the next operation starts the setup again. On SQLite, the constructor creates the table.

Run one lookup before your application accepts requests. If the database has a problem, the store logs the cause at startup and the lookup fails. To let the application start in that case, catch the error, and a later operation starts the setup again. Without this step, the first requests can wait longer than the store timeout of the middleware (500 ms by default), and the middleware responds with 503.

```javascript
await store.lookup("startup", "startup").catch(() => {});
```

The setup opens one connection in addition to the connections of the pool, and closes it again. On PostgreSQL, the store does the same for each missing index.

### Database privileges

If the database user does not have the privileges to create the table, run one lookup as a user that has them. On PostgreSQL, do not close that store until the indexes `idx_fingerprint` and `idx_expires_at` exist, because the store creates them after the lookup. If an index is still missing, create it with the statement below. After that, the store needs only `SELECT`, `INSERT`, `UPDATE` and `DELETE` on the table. On PostgreSQL, it also needs `USAGE` on the schema, and the two users must use the same schema.

### Missing indexes on PostgreSQL

The store creates missing indexes in the background, after the first operation. An open write transaction can prevent this. The store then logs the names of the missing indexes and works without them, but slower. The next instance that starts tries again.

PostgreSQL blocks writes to the table while it builds an index, and each lookup is also a write. If the table is large, create the missing index before you start the store:

```sql
CREATE INDEX CONCURRENTLY idx_fingerprint ON idempotency_records (fingerprint);
CREATE INDEX CONCURRENTLY idx_expires_at ON idempotency_records (expires_at);
```

Run each command separately, outside a transaction, in the schema that the store uses. If a command fails or stops before it is complete, it can leave an invalid index, which the store does not repair. Remove that index with `DROP INDEX CONCURRENTLY`, then run the command again.

### Missing indexes on MySQL

A new table has its indexes from the start. The store does not add an index to a table that exists, because MySQL can block the table during the change. It logs the names of the columns that have no index. Create the indexes that the log names:

```sql
CREATE INDEX idx_fingerprint ON idempotency_records (fingerprint);
CREATE INDEX idx_expires_at ON idempotency_records (expires_at);
```

### MySQL tables from earlier versions

The store does not change a table that exists. In a table from an earlier version, keys that differ only in case are the same key, and the store cannot save a response larger than 64 KB. If the character set of the table is not `utf8mb4`, for example `latin1`, it also cannot save a response with emoji. To correct this, change the table:

```sql
ALTER TABLE idempotency_records
  MODIFY `key` VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
  MODIFY response_headers TEXT CHARACTER SET utf8mb4,
  MODIFY response_body MEDIUMTEXT CHARACTER SET utf8mb4;
```

This statement can block the table while it runs. If the table is large, run it when the application has little traffic. If it fails with `ER_DUP_ENTRY`, two keys differ only in trailing spaces, and the table does not change.

## Stored keys

The `key` column contains a hash of the method, the path, the user and the idempotency key. You cannot find a record by the key that the client sent. See [Upgrade to records for each route](https://js.idempot.dev/guide/configuration#upgrade-to-records-for-each-route).

## API

### `new BunSqlIdempotencyStore(connectionString, options?)`

Creates a new store instance.

- `connectionString`: Database connection string or path (default: `sqlite://idempotency.db`)
- `options.lazy`: Don't create connection until first query (default: `false`)
- `options.connectionTimeout`: Time limit in seconds for a connection attempt to PostgreSQL or MySQL (default: `4`). Bun ignores this option in the connection string.

### `store.lookup(key, fingerprint)`

Look up an idempotency record by key and fingerprint. Returns `{byKey, byFingerprint}`.

### `store.startProcessing(key, fingerprint, ttlMs, { lockTtlMs })`

Mark a request as being processed. Creates a new record with status `'processing'`, which holds the key for `lockTtlMs`. Without the last argument, the record holds the key for `ttlMs`. Returns a claim to give to `complete`.

### `store.complete(key, response, { claim, ttlMs })`

Mark a request as complete with its response data. Updates the record with status `'complete'`, which is available for `ttlMs` from this call. If another request claimed the key, or if the lock time ended and a lookup removed the record, rejects with `IdempotencyClaimLostError`. Without the last argument, the record keeps its expiry time and the store does not compare the claim.

### `store.close()`

Close the database connection. Call this on shutdown, and wait for the promise. On SQLite, if `complete` waits for a lock, `close` first waits until the response is saved or lost.

## Example with Hono

```javascript
import { Hono } from "hono";
import { idempotency } from "@idempot/hono-middleware";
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

This package ships a `.d.ts` declaration file generated from the JSDoc-annotated source. TypeScript picks it up automatically via the `types` field in `package.json`.

```typescript
import { BunSqlIdempotencyStore } from "@idempot/bun-sql-store";
```

## License

BSD-3-Clause
