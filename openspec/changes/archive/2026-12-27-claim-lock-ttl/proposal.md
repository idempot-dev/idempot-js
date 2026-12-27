# Proposal

## Why

One option, `ttlMs`, sets two different times: how long a response can be replayed, and how long a request in progress holds its key (issue #263). If a process stops before it saves the response, each retry gets a `409` for 24 hours by default. If a record expires while its handler runs, a retry can claim the key, and the late response of the first handler then replaces the response of the retry.

## What Changes

- Add the option `lockTtlMs`: the time that a request in progress holds its key. The default is 15 minutes. If it is more than `ttlMs`, `ttlMs` applies.
- The time in `ttlMs` starts when the store saves the response. Now it starts at the claim.
- A store saves a response only if the request still holds its claim. If not, the store changes nothing, and core logs that the response is lost.
- A lost claim does not count as a store failure in the circuit breaker.
- The store interface gets optional arguments: `startProcessing` receives `lockTtlMs` and returns a claim, and `complete` receives the claim and `ttlMs`. A store that ignores them works as it does now.
- On PostgreSQL, the removal of expired records no longer deletes a record that another request renews at the same time. This defect exists now.
- The tables of the SQL stores do not change, so users have no migration of data. An application that wraps a store must pass the new arguments and return the claim.

Behavior that users can notice: if a handler runs for more than 15 minutes, a retry after that time runs the handler again. Now this occurs after 24 hours. These users must increase `lockTtlMs`.

Not in scope:

- A function that extends the lock while a handler runs.
- Recovery after a lost reply to a claim. It needs a unique token from the caller. The lock limits the block to `lockTtlMs`.
- The DynamoDB store (#235), which is not merged. It needs the same change on its own branch.

## Capabilities

### New Capabilities

- `claim-lifetime`: how long a request holds its key, when a response can be saved, and how long it can be replayed

### Modified Capabilities

- `option-validation`: adds the limits of `lockTtlMs`
- `redis-fingerprint-index`: a saved response renews its fingerprint entry, unless the entry points to another key

## Impact

- **Core:** `default-options.js`, `validation.js`, `request-flow.js`, `resilience.js`, `errors.js`, `store/interface.js` and their tests. A new public error class, `IdempotencyClaimLostError`.
- **Stores:** SQLite, PostgreSQL, MySQL, Bun SQL and Redis, and the shared store tests.
- **Release:** two pull requests with `feat` commits. The change to core must be released before the stores use it (`AGENTS.md`).
- **Documentation:** the configuration guide, the reference for core and errors, the framework and store pages, and the package READMEs.
- **Idempotency-Key specification:** section 2.3 lets the resource define its expiration policy, and section 2.5.2 requires the resource to publish it. Section 2.6 says that a concurrent request SHOULD get a conflict error. After `lockTtlMs`, the library cannot tell a slow request from one that stopped, so it accepts the retry. For the same reason, a request with the same key and a different payload can claim the key after `lockTtlMs` if the first request saved no response. It then gets no 422, which section 2.7 says that it SHOULD get (section 2.2 forbids the reuse). Section 2.3 permits a key to expire. Both deviations exist now, after `ttlMs`.
- **Dependencies:** none.
