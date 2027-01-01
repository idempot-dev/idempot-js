# @idempot/sqlite-store

SQLite storage backend for idempotency.

## Installation

```bash
npm install @idempot/sqlite-store better-sqlite3
```

## Usage

```javascript
import { SqliteIdempotencyStore } from "@idempot/sqlite-store";

const store = new SqliteIdempotencyStore({ path: "./idempotency.db" });

// Close on shutdown
process.on("SIGINT", async () => {
  await store.close();
  process.exit(0);
});
```

For development, you can keep the records in memory. They are lost when the process stops:

```javascript
const store = new SqliteIdempotencyStore({ path: ":memory:" });
```

## Stored keys

The `key` column contains a hash of the method, the path, the user and the idempotency key. You cannot find a record by the key that the client sent. See [Upgrade to records for each route](https://js.idempot.dev/guide/configuration#upgrade-to-records-for-each-route).

## SQLite files with more than one connection

If another connection holds the write lock of the SQLite file, `lookup` and `startProcessing` wait for at most 100 ms for the lock. They then fail with `SQLITE_BUSY`. The constructor creates the table, and it waits for at most 5 seconds.

`complete` tries again for at most 5 seconds, and it does not block the event loop. After `resilience.timeoutMs`, the middleware logs `Failed to cache response` and continues, but the store can still save the response. If the lock stays for longer than 5 seconds, the response is lost. Retries then get a `409` until `lockTtlMs` ends, and the next retry runs the handler again.

The wait of `lookup` and `startProcessing` blocks the event loop, because `better-sqlite3` is synchronous. Concurrent operations wait one after another, so the waits add up. For example, 20 concurrent lookups can block all routes of the application for 2 seconds. The middleware can then report a store timeout and not `SQLITE_BUSY`. If many operations fail, the circuit breaker opens, and requests get a `503` for `resilience.resetTimeoutMs`.

Keep the write transactions of other connections short. If they are frequently longer than 100 ms, use PostgreSQL or MySQL.

You can set a different limit after you create the store. A higher limit also blocks the event loop for longer:

```javascript
const store = new SqliteIdempotencyStore({ path: "./idempotency.db" });
store.db.pragma("busy_timeout = 250");
```

If you increase the limit, also increase `resilience.timeoutMs` of the middleware. A lookup has three attempts by default, with a delay of 100 ms between them. For a limit of 250 ms, set `timeoutMs` to more than 950 ms. Otherwise, a blocked lookup reaches the store timeout before its last attempt ends.

## API

### `new SqliteIdempotencyStore(options)`

Creates a new SQLite store.

**Options:**

- `path`: Database path (default: `"./idempotency.db"`, use `":memory:"` for in-memory)

### `store.lookup(key, fingerprint)`

Look up an idempotency record by key and fingerprint. Returns `{byKey, byFingerprint}`.

### `store.startProcessing(key, fingerprint, ttlMs, { lockTtlMs })`

Mark a request as being processed. Creates a new record with status `'processing'`, which holds the key for `lockTtlMs`. Without the last argument, the record holds the key for `ttlMs`. Returns a claim to give to `complete`.

### `store.complete(key, response, { claim, ttlMs })`

Mark a request as complete with its response data. Updates the record with status `'complete'`, which is available for `ttlMs` from this call. If another request claimed the key, or if the lock time ended and a lookup removed the record, rejects with `IdempotencyClaimLostError`. Without the last argument, the record keeps its expiry time and the store does not compare the claim.

### `store.close()`

Close the database connection. Call this on shutdown, and wait for the promise. If `complete` waits for a lock, `close` first waits until the response is saved or lost.

## TypeScript Support

This package ships a `.d.ts` declaration file generated from the JSDoc-annotated source. TypeScript picks it up automatically via the `types` field in `package.json`.

```typescript
import { SqliteIdempotencyStore } from "@idempot/sqlite-store";
```

## License

BSD-3-Clause
