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

// Close on shutdown
process.on("SIGINT", async () => {
  await store.close();
  process.exit(0);
});
```

If more than one app uses the same Redis database, give each app its own prefix:

```javascript
const store = new RedisIdempotencyStore({
  client: redis,
  prefix: "myapp:idempotency:"
});
```

## Redis configuration

Use an ioredis `Redis` client with standalone Redis. The store does not support Redis Cluster.

The client needs [`EVAL`](https://redis.io/docs/latest/commands/eval/), `GET` and `SET` access to both `<prefix><key>` and `fingerprint:<fingerprint>`, including any ioredis `keyPrefix`. With a custom prefix, the second pattern is `fingerprint:<prefix><fingerprint>`.
If you upgrade from a version that did not add a custom prefix to the `fingerprint:` entries, the store does not find the old entries. Until they expire, it can miss a payload that a client sends again with a different idempotency key. The same applies between old and new versions that run together during an upgrade. Lookups by idempotency key are not affected.

A successful claim writes the record and its fingerprint entry in one script execution. A completion with a claim also uses one script execution, and gives both the same new expiry time. If the connection drops before the reply, the caller cannot tell whether Redis applied the write. [ioredis can resend the script on reconnect](https://github.com/redis/ioredis#auto-reconnect). If the record expires before the resend, Redis can accept a new claim and replace the fingerprint entry.

To disable automatic resends, set `autoResendUnfulfilledCommands: false` on the client. Set a finite `commandTimeout` to bound the caller's wait. A timeout does not undo a write Redis already applied.

The [ioredis offline queue](https://github.com/redis/ioredis#offline-queue) is separate from resends. A queued command can still run after reconnect, even if the caller times out. Set `enableOfflineQueue: false` to fail commands instead of queueing them when the client cannot send them.

## Stored keys

The Redis key of a record contains the prefix and a hash of the method, the path, the user and the idempotency key. You cannot find a record by the key that the client sent. See [Upgrade to records for each route](https://js.idempot.dev/guide/configuration#upgrade-to-records-for-each-route).

## Persistence

Configure [Redis persistence](https://redis.io/docs/latest/operate/oss_and_stack/management/persistence/), preferably with AOF. If Redis loses its records in a restart, a request that a client sends again can run a second time.

## API

### `new RedisIdempotencyStore(options)`

Creates a new Redis store.

**Options:**

- `client`: Redis client instance (ioredis)
- `prefix`: Key prefix (default: `"idempotency:"`). Give each app that shares a Redis database its own prefix. The constructor throws if the prefix is empty or starts with `fingerprint:`, because records and `fingerprint:` entries can then have the same names

### `store.lookup(key, fingerprint)`

Look up a record by key and fingerprint. Returns `{byKey, byFingerprint}`. The fingerprint lookup returns `null` if the referenced record is missing or has a different fingerprint.

### `store.startProcessing(key, fingerprint, ttlMs, { lockTtlMs })`

Mark a request as being processed. Creates a new record with status `'processing'`, which holds the key for `lockTtlMs`. Without the last argument, the record holds the key for `ttlMs`. Returns a claim to give to `complete`.

### `store.complete(key, response, { claim, ttlMs })`

Mark a request as complete with its response data. Updates the record with status `'complete'`, which is available for `ttlMs` from this call. If another request claimed the key, or if the lock time ended and Redis removed the record, rejects with `IdempotencyClaimLostError`. Without the last argument, the record keeps its expiry time, and the store does not make sure that the request still holds its claim. If the record changes during such a call, it rejects with `IdempotencyClaimLostError`.

### `store.close()`

Close the Redis connection.

## TypeScript Support

This package ships a `.d.ts` declaration file generated from the JSDoc-annotated source. TypeScript picks it up automatically via the `types` field in `package.json`.

```typescript
import { RedisIdempotencyStore } from "@idempot/redis-store";
```

## License

BSD-3-Clause
