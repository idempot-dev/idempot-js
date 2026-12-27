# Design

## Context

See `proposal.md` for the motivation. These facts shape the approach:

- A store reclaims a record only if `expires_at <= now`, and it then writes `now` plus the time to live. For one key, each reclaim thus writes a later `expires_at` than the claim before it. This does not depend on equal clocks, because the store compares and writes with the same `now`.
- Users install the middleware and the store separately. The published packages pin an exact version of `@idempot/core`, so the two can use different versions.
- The PostgreSQL store sends `complete` again on another connection after an error (`repeatable: true`). ioredis can also send a script again after it reconnects.
- With Bun on MySQL, the row count of an `UPDATE` contains only the rows that changed.
- Redis removes an expired record itself. `complete` in the Redis store reads and writes in separate commands, so it is not atomic.
- The circuit breaker counts each rejected `complete` as a failure. The only exception is `IdempotencyKeyExistsError`.

## Goals / Non-Goals

**Goals:**

- No change to a table, and no major version.
- All combinations of old and new middleware and stores are at least as safe as now. The exception is an application that wraps or subclasses a store and drops an argument or the claim: see the migration plan.
- Core does not know what a claim contains.

**Non-Goals:**

- Protection for a handler that runs longer than its lock. The second run is possible, but its response is not replaced.
- A shorter block for records that an older version claimed. They keep their expiry time.

## Decisions

### 1. The expiry time identifies the claim

`startProcessing` returns the `expires_at` that it wrote, and `complete` compares it. The facts in the context make it different for each reclaim of a key.

Alternative: a random token in a new column, as in the issue. It needs an `ALTER TABLE` from each user of a SQL store, because the stores do not change a table that exists. It protects against one more case, which is the first risk below.

### 2. The claim is opaque, and the new arguments are optional

```
startProcessing(key, fingerprint, ttlMs, { lockTtlMs }?) -> Promise<unknown>
complete(key, response, { claim, ttlMs }?)
```

Core gives the claim back to the store and does not read it. A SQL claim contains `expiresAt`. A Redis claim also contains the fingerprint, because the script needs the name of the index entry before it runs.

`ttlMs` keeps its position and its meaning. An older store ignores the last argument, uses `ttlMs` for the full record, and works as it does now. Without the last argument, a new store does what it does now: `complete` finds the record by its key and keeps the expiry time. Core passes the last argument to `complete` only if the store returned a claim.

The declared result is `Promise<unknown>`. With `object | undefined`, TypeScript rejects each existing store class that returns `Promise<void>`.

A wrapper of a store must pass all arguments and return the claim. If it passes `lockTtlMs` but drops the claim, the response is available only for the lock time. The interface and its reference page state this rule.

Alternative: give the lock time in place of `ttlMs`. An older store then drops each saved response after the lock time, and a retry runs the handler again without an error.

Alternative: a capability flag on the store. It adds a second thing that a store must get right, and the optional argument already gives the safe result.

### 3. Core applies the limit, and stores do not

The request flow passes `Math.min(lockTtlMs, ttlMs)`. Each store then uses the value as it is.

### 4. A completion writes only on its own claim, and accepts its own result

The store writes only if `expires_at` is the expiry time of the claim. It calculates the new expiry time one time for each call. If the write changes no row, the store reads the record. If its `status` is `complete` and its `expires_at` is the new expiry time of this call, the call succeeds without a write. In all other cases, the claim is lost.

Only the stores that can see such a repeat do the read: PostgreSQL, Bun SQL on MySQL, and the Redis script. The two SQLite drivers run each statement in the process. The sources of `mysql2` 3.27.0 and Bun 1.5.0 do not send a failed query again, and `mysql2` counts a matched row also if it does not change.

The read makes a repeat of the same statement succeed: for the second connection of PostgreSQL, and for a row count of 0 from Bun on MySQL.

Alternative: accept both states in the condition of the write. If a request and its retry then complete in the same millisecond, both calculate the same new expiry time, and the late response replaces the other one.

A SQL store does not also compare `expires_at` with the clock. If the lock ended but no request reclaimed the key, the claim is still the latest one. To save the response is then safer than to drop it, because the next retry gets a replay. This differs from the issue, which rejects that call. If a lookup already deleted the row, or in Redis, the store rejects the call.

### 5. Redis completes in one script

The script reads the record, compares `expiresAt` with the rules of decision 4, writes the full new record, and renews the index entry, as in the delta for `redis-fingerprint-index`. The store makes the JSON text of the new record in JavaScript, so the script only decodes JSON and never encodes it. The current path stays for a call without a claim.

### 6. A separate error for a lost claim

Core exports `IdempotencyClaimLostError`. The stores throw it from a `complete` call with a claim, and the `errorFilter` of the circuit breaker excludes it. Without this, a group of slow handlers can open the circuit, and healthy requests then get a `503`. The request flow logs it with the other errors of `complete`.

The error does not tell if the record is missing or if another request claimed it. To find that out, the store needs one more read, and the result is the same for the user.

### 7. 15 minutes as the default

A lock that is too short runs a handler twice. A lock that is too long makes a client wait. The first is worse, and handlers now have 24 hours, so the default is well above the 60 seconds in the issue. An application with short handlers can decrease it.

### 8. Two pull requests, and a separate one for decision 9

The fix of decision 9 also applies to the current behavior, so it has its own pull request and does not wait for core.

1. **Core:** the option, the validation, the request flow, the error, the interface and its reference page. With the current stores, the option has no effect. The JSDoc of the option says that the store must support it.
2. **Stores:** the characterization tests, the five stores, the shared store tests and the user documentation. It is based on the first branch and stays a draft until core is released.

The guide goes in the second pull request, so that it does not describe an option without an effect.

### 9. The PostgreSQL purge checks the expiry time again

On PostgreSQL, a lookup deletes the expired rows that a subquery selects. If another transaction renews such a row at the same time, the `DELETE` waits for the lock and then deletes the renewed row. A test with two connections shows this on the current statement. It can already delete a new claim, and with decision 4 it can also delete a saved response.

The outer `DELETE` gets the condition `expires_at + 0 <= $1`. PostgreSQL evaluates it again after the wait, and the same test then keeps the row. Without `+ 0`, PostgreSQL can use the index on `expires_at` for this condition and read all expired records in each lookup, if its statistics are old. In a test with 50000 expired records, the median lookup took 35 ms in place of 0.6 ms. The PostgreSQL store and the Bun SQL store both need it. The other databases have the condition on the `DELETE` itself.

## Risks / Trade-offs

- [Two claims of one key complete in the same millisecond, and the late one gets no error] → The saved response is correct, because the late call does not write. Only the log entry is missing.
- [Two keys have the same payload in Redis, the first completes and the second stops] → The fingerprint entry points to the second key and ends with its lock. A third key with that payload then runs, although the first response is still stored. Now the entry stays for `ttlMs`. This needs two simultaneous requests with different keys and the same payload. To replace the entry of a live claim is worse, because the store then cannot find that claim.

- [If a record is deleted early, a new claim can get the same `expires_at` as the old one] → Both claims must give the same millisecond. For one server and one lock time, the deletion and the new claim must occur in the millisecond of the first claim. With different clocks or lock times, it is a coincidence of one millisecond. A random token removes the case, and the opaque claim permits it later without a change to core.
- [On MySQL, a completion now changes the index on `expires_at`, so it can deadlock with the purge of a lookup] → MySQL undoes one of the two statements. If this is the completion, the store runs it again, at most three times in all. The condition on the claim makes this safe. A test with two connections shows the deadlock and the repeat. MySQL can also undo the lookup. In a test with 16 parallel workers, this occurred in fewer than 2% of the lookups, and in none without claims. The middleware tries a failed lookup again, so no request failed. With `maxRetries` of 0 or 1, such a request gets a `503`. A purge that first reads the expired keys without a lock can prevent this, and is a separate change.
- [A handler that runs for more than 15 minutes can run twice] → The guide and the release notes tell these users to increase `lockTtlMs`.
- [A handler failed after a part of its work, and the adapter saved no response] → The next retry runs the handler after the lock time, not after 24 hours. The guide says this where it now says that retries get a `409` until the record expires.
- [A server clock that is ahead of the others ends locks early] → The same is true for `ttlMs` now, but the lock is shorter. The guide says that the lock must be longer than the slowest handler plus the clock difference.
- [The store and the middleware load different copies of core, so `instanceof` does not match] → The circuit breaker counts a lost claim as a failure, as it does now for each error of `complete`. The reference already requires one copy of core.

## Migration Plan

Most users have no steps. An application that wraps or subclasses a store must pass all arguments of `startProcessing` and `complete`, and return the claim. For example, an override of `complete(key, response)` that calls `super.complete(key, response)` drops the claim. With a new store, its responses are then available only for the lock time, and a later retry runs the handler again without an error. The upgrade note in the guide and in the store commits tells these users.

Old and new instances can share a store during a deploy: both use the same columns. An old instance still completes by key only, so the protection against a late response is complete only after all instances are updated. A rollback needs no steps. Records with a claim from an older version keep the expiry time that they have.
