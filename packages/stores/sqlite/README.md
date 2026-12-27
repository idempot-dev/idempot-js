# @idempot/sqlite-store

SQLite storage backend for idempotency.

## Installation

```bash
npm install @idempot/sqlite-store better-sqlite3
```

## Usage

```javascript
import { SqliteIdempotencyStore } from "@idempot/sqlite-store";

// In-memory (development)
const store = new SqliteIdempotencyStore({ path: ":memory:" });

// Persistent file
const store = new SqliteIdempotencyStore({ path: "./idempotency.db" });

// Close on shutdown
process.on("SIGINT", () => {
  store.close();
  process.exit(0);
});
```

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
   import { SqliteIdempotencyStore } from "@idempot/sqlite-store";
   ```

3. JSDoc comments provide full type safety: parameter types, return types, and detailed documentation in your IDE.

This approach simplifies maintenance while giving TypeScript users an excellent developer experience.

## License

BSD-3-Clause
