# Proposal

## Why

The middleware finds a stored record by the raw `Idempotency-Key` of the client. If a client uses a key again on a different endpoint, it gets the response of the first endpoint, and the second handler does not run ([#260](https://github.com/idempot-dev/idempot-js/issues/260)). If two users send the same key and body, the second user gets the response of the first user ([#264](https://github.com/idempot-dev/idempot-js/issues/264)). Both defects have one cause: the identity of a record contains only the key.

## What Changes

- **BREAKING** A record belongs to one operation: the HTTP method, the path, the user if the application gives one, and the key. A key that a client uses again on a different path starts a new operation. Now it causes a replay, a `409` or a `422`.
- **BREAKING** The query string is part of the payload comparison. The same key on the same path with a different query string gets a `422`. Now it gets a replay.
- Add the option `scope`: a function that gets the request of the framework and returns the user, the tenant or another owner of the key. Without it, users on the same path still share keys.
- If `scope` throws or returns an invalid value, the middleware refuses the request with a `503` problem response. The handler does not run. Only `undefined` means that the request has no user.
- The `409` for a payload with a different key applies only in one operation scope: the same method, path and user.
- Records from earlier versions stay valid until they expire, so a retry with the same key after an upgrade does not run the handler again.

Not in scope:

- A change to a store, its table or the store interface.
- A function that lists or deletes the records of one user.
- An option that excludes parts of the query string.
- The migration to draft -09, and the header allowlist in `replay-header-allowlist`.

## Capabilities

### New Capabilities

- `record-identity`: which requests belong to the same operation, how an application separates users, and how records from earlier versions apply

### Modified Capabilities

- `option-validation`: adds the check of `scope`

## Impact

- **Core:** `request-flow.js`, `default-options.js`, `validation.js`, `problem-json.js`, a new internal module for the identity, and their tests.
- **Adapters:** Hono, Express, Fastify and Bun give the URL and their request object to the request flow.
- **Stores:** no change. The key and the fingerprint that a store receives have a new format of 64 characters, which fits all tables from the current and the earlier guides.
- **Tools that read the table:** the `key` column no longer contains the key of the client. A query for a client key finds only records from earlier versions.
- **Release:** two pull requests. The first adds the interface to core and must be released before the adapters use it (`AGENTS.md`). The second is a major release of the adapters, but not of core.
- **Documentation:** the configuration guide, the guide for shared middleware, the reference for core and errors, the page of problem types, the framework and store pages, the package READMEs and `ARCHITECTURE.md`.
- **Idempotency-Key specification:** section 2.2 lets the resource owner define the uniqueness of a key, so the scope is permitted. Section 2.4 makes the fingerprint from "request payload data". The query string is not strictly payload, so its use in the comparison is a policy of this library.
- **Dependencies:** none.
