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
process.on("SIGINT", () => {
  store.close();
  process.exit(0);
});
```

For development, you can keep the records in memory. They are lost when the process stops:

```javascript
const store = new SqliteIdempotencyStore({ path: ":memory:" });
```

## Stored keys

The `key` column contains a hash of the method, the path, the user and the idempotency key. You cannot find a record by the key that the client sent. See [Upgrade to records for each route](https://js.idempot.dev/guide/configuration#upgrade-to-records-for-each-route).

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

Close the database connection. Call this on shutdown.

## TypeScript Support

This package ships a `.d.ts` declaration file generated from the JSDoc-annotated source. TypeScript picks it up automatically via the `types` field in `package.json`.

```typescript
import { SqliteIdempotencyStore } from "@idempot/sqlite-store";
```

## License

BSD-3-Clause
