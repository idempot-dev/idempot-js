# @idempot/mysql-store

MySQL storage backend for idempotency.

## Installation

```bash
npm install @idempot/mysql-store mysql2
```

## Usage

```javascript
import { MysqlIdempotencyStore } from "@idempot/mysql-store";

const store = new MysqlIdempotencyStore({
  host: "localhost",
  port: 3306,
  database: "myapp",
  user: "root",
  password: "password"
});

// Close on shutdown
process.on("SIGINT", async () => {
  await store.close();
  process.exit(0);
});
```

## Schema

The store creates a table named `idempotency_records` with:

- `key` (VARCHAR(255), case-sensitive, PRIMARY KEY)
- `fingerprint` (VARCHAR(255), indexed)
- `status` (VARCHAR(50): 'processing' or 'complete')
- `response_status` (INT)
- `response_headers` (TEXT)
- `response_body` (MEDIUMTEXT)
- `expires_at` (BIGINT, Unix time in milliseconds, indexed)

The first operation creates the table and its indexes if the table does not exist. Operations wait for this setup, for at most 5 seconds. If the setup fails, the store logs the cause, and the next operation starts the setup again.

Run one lookup before your application accepts requests. If the database has a problem, the store logs the cause at startup and the lookup fails. To let the application start in that case, catch the error, and a later operation starts the setup again. Without this step, the first requests can wait longer than the store timeout of the middleware (500 ms by default), and the middleware responds with 503.

```javascript
await store.lookup("startup", "startup").catch(() => {});
```

If the database user does not have the `CREATE` privilege, create the table before you start the application. If you set the `tableName` option, use that name:

```sql
CREATE TABLE idempotency_records (
  `key` VARCHAR(255) COLLATE utf8mb4_bin PRIMARY KEY,
  fingerprint VARCHAR(255) NOT NULL,
  status VARCHAR(50) NOT NULL,
  response_status INT,
  response_headers TEXT,
  response_body MEDIUMTEXT,
  expires_at BIGINT NOT NULL,
  INDEX idx_fingerprint (fingerprint),
  INDEX idx_expires_at (expires_at)
) DEFAULT CHARSET = utf8mb4;
```

The user then needs `SELECT`, `INSERT`, `UPDATE` and `DELETE` on the table. The connection must use the `utf8mb4` character set, which is the default of `mysql2`.

### Missing indexes

The store does not add an index to a table that exists, because MySQL can block the table during the change. It logs the names of the columns that have no index. Without the indexes, each lookup reads the full table. On a large table, a lookup can then take longer than the store timeout of the middleware. Create the indexes that the log names:

```sql
CREATE INDEX idx_fingerprint ON idempotency_records (fingerprint);
CREATE INDEX idx_expires_at ON idempotency_records (expires_at);
```

### Tables from earlier versions

The store does not change a table that exists. Earlier versions of this guide gave other column types. With those types, keys that differ only in case are the same key, and the store cannot save a response larger than 64 KB. If the character set of the table is not `utf8mb4`, for example `latin1`, it also cannot save a response with emoji. To correct this, change the table:

```sql
ALTER TABLE idempotency_records
  MODIFY `key` VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
  MODIFY response_headers TEXT CHARACTER SET utf8mb4,
  MODIFY response_body MEDIUMTEXT CHARACTER SET utf8mb4;
```

This statement can block the table while it runs. If the table is large, run it when the application has little traffic. If it fails with `ER_DUP_ENTRY`, two keys differ only in trailing spaces, and the table does not change.

## API

### `new MysqlIdempotencyStore(options)`

Creates a new MySQL store. Options are passed directly to `mysql2.createPool()`.

> **mysql2 >= 3.26:** mysql2 refuses the `caching_sha2_password` RSA public-key handshake (the MySQL 8 default) over connections without TLS. Enable TLS with the `ssl` option, or provide the server key with `serverPublicKey`. `allowPublicKeyRetrieval: true` also works, but lets anyone on the network path substitute their own key and recover the password.

**Common Options:**

- `connectionString`: MySQL connection string (e.g., `mysql://user:pass@host:port/db`)
- `host`: MySQL host (default: `localhost`)
- `port`: MySQL port (default: `3306`)
- `user`: MySQL user (default: `root`)
- `password`: MySQL password
- `database`: MySQL database name
- `connection`: Object with more `mysql2` pool options. If an option is also at the top level, the top-level value applies. Separate fields, for example `host`, override `connectionString`, also when they are in `connection`.
- `connectTimeout`: Time limit in milliseconds for a connection attempt (default: `4000`). You can also set it in `connectionString`.
- `tableName`: Name of the table (default: `idempotency_records`)
- `pool`: A pool from `mysql2/promise` that the store uses instead of its own. The pool must have `getConnection()`, so a single connection does not work. Set `connectTimeout` on this pool to less than 5 seconds. The default of `mysql2` is 10 seconds, and an attempt that stalls keeps its place in the pool for that time.

**Pool Options:**

- `connectionLimit`: Maximum connections in pool (default: `10`)
- `queueLimit`: Maximum queued connections
- `waitForConnections`: Wait for available connection (default: `true`)

See [mysql2 documentation](https://github.com/sidorares/node-mysql2#connection-options) for all available options.

When the store creates its own pool it enables `multipleStatements` so a lookup
reads the record and the expired keys in one round trip (all values are bound
placeholders). It sends a second statement only to delete expired records. Pools passed via the `pool` option keep
mysql2's defaults; lookups then use a single `key = ? OR fingerprint = ?`
SELECT instead.

### `store.lookup(key, fingerprint)`

Look up an idempotency record by key and fingerprint. Returns `{byKey, byFingerprint}`.

### `store.startProcessing(key, fingerprint, ttlMs, { lockTtlMs })`

Mark a request as being processed. Creates a new record with status `'processing'`, which holds the key for `lockTtlMs`. Without the last argument, the record holds the key for `ttlMs`. Returns a claim to give to `complete`.

### `store.complete(key, response, { claim, ttlMs })`

Mark a request as complete with its response data. Updates the record with status `'complete'`, which is available for `ttlMs` from this call. If another request claimed the key, or if the lock time ended and a lookup removed the record, rejects with `IdempotencyClaimLostError`. Without the last argument, the record keeps its expiry time and the store does not compare the claim.

### `store.close()`

Close the connection pool. If the database does not reply to a connection attempt, this call fails when `connectTimeout` ends.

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
   import { MysqlIdempotencyStore } from "@idempot/mysql-store";
   ```

3. JSDoc comments provide full type safety: parameter types, return types, and detailed documentation in your IDE.

This approach simplifies maintenance while giving TypeScript users an excellent developer experience.

## License

BSD-3-Clause
