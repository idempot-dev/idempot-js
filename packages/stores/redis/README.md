# @idempot/redis-store

Redis storage backend for idempotency.

## Installation

```bash
npm install @idempot/redis-store ioredis
```

## Usage

```javascript
import { RedisIdempotencyStore } from "@idempot/redis-store";
import Redis from "ioredis";

const redis = new Redis();
const store = new RedisIdempotencyStore({ client: redis });

// Or with prefix
const store = new RedisIdempotencyStore({
  client: redis,
  prefix: "myapp:idempotency:"
});

// Close on shutdown
process.on("SIGINT", async () => {
  await store.close();
  process.exit(0);
});
```

## Redis configuration

Use an ioredis `Redis` client with standalone Redis. The store does not support Redis Cluster.

The client needs [`EVAL`](https://redis.io/docs/latest/commands/eval/), `GET` and `SET` access to both `<prefix><key>` and `fingerprint:<fingerprint>`, including any ioredis `keyPrefix`. With a custom prefix, the second pattern is `fingerprint:<prefix><fingerprint>`. Keep the record and index key patterns separate. For example, do not set the store prefix to `fingerprint:`.

If you upgrade from a version that did not add a custom prefix to the `fingerprint:` entries, the store does not find the old entries. Until they expire, it can miss a payload that a client sends again with a different idempotency key. The same applies between old and new versions that run together during an upgrade. Lookups by idempotency key are not affected.

A successful claim writes the record and its fingerprint entry in one script execution. A completion with a claim also uses one script execution, and gives both the same new expiry time. If the connection drops before the reply, the caller cannot tell whether Redis applied the write. [ioredis can resend the script on reconnect](https://github.com/redis/ioredis#auto-reconnect). If the record expires before the resend, Redis can accept a new claim and replace the fingerprint entry.

To disable automatic resends, set `autoResendUnfulfilledCommands: false` on the client. Set a finite `commandTimeout` to bound the caller's wait. A timeout does not undo a write Redis already applied.

The [ioredis offline queue](https://github.com/redis/ioredis#offline-queue) is separate from resends. A queued command can still run after reconnect, even if the caller times out. Set `enableOfflineQueue: false` to fail commands instead of queueing them when the client cannot send them.

## API

### `new RedisIdempotencyStore(options)`

Creates a new Redis store.

**Options:**

- `client`: Redis client instance (ioredis)
- `prefix`: Key prefix (default: `"idempotency:"`). Give each app that shares a Redis database its own prefix, and do not use an empty prefix. An empty prefix shares its `fingerprint:` entries with the default prefix

### `store.lookup(key, fingerprint)`

Look up a record by key and fingerprint. Returns `{byKey, byFingerprint}`. The fingerprint lookup returns `null` if the referenced record is missing or has a different fingerprint.

### `store.startProcessing(key, fingerprint, ttlMs, { lockTtlMs })`

Mark a request as being processed. Creates a new record with status `'processing'`, which holds the key for `lockTtlMs`. Without the last argument, the record holds the key for `ttlMs`. Returns a claim to give to `complete`.

### `store.complete(key, response, { claim, ttlMs })`

Mark a request as complete with its response data. Updates the record with status `'complete'`, which is available for `ttlMs` from this call. If another request claimed the key, or if the lock time ended and Redis removed the record, rejects with `IdempotencyClaimLostError`. Without the last argument, the record keeps its expiry time and the store does not compare the claim.

### `store.close()`

Close the Redis connection.

## Persistence

Ensure Redis persistence is configured (AOF strongly recommended). See [Redis persistence](https://redis.io/docs/latest/operate/oss_and_stack/management/persistence/).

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
   import { RedisIdempotencyStore } from "@idempot/redis-store";
   ```

3. JSDoc comments provide full type safety: parameter types, return types, and detailed documentation in your IDE.

This approach simplifies maintenance while giving TypeScript users an excellent developer experience.

## License

BSD-3-Clause
