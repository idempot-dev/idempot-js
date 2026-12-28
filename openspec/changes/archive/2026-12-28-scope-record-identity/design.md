# Design

## Context

See [the proposal](proposal.md) for the motivation and [the spec](specs/record-identity/spec.md) for the behavior.

- The request flow is in one module, `packages/core/src/request-flow.js`. It gives the raw key and a hash of the body to `store.lookup` and `store.startProcessing`. The adapters give it the method, the headers and the body, but not the URL.
- The store interface has two strings, `key` and `fingerprint`. Applications can write their own stores, and the DynamoDB store (#235) is not merged.
- The stores do not migrate a table that exists. In MySQL, `key` is `VARCHAR(255)`, and `maxKeyLength` is 255 by default. A longer stored key thus needs an `ALTER TABLE` by each user.
- `validateIdempotencyKey` rejects a key with a comma.
- An earlier plan (#268) and its pull requests (#269 to #278) are closed. This design keeps their main idea, a scoped key and a scoped fingerprint in an unchanged store interface. Decisions 1, 2, 4 and 5 differ from it.

## Goals / Non-Goals

**Goals:**

- One module in core knows how an identity is made. Adapters and stores do not.
- No user must change a table.
- A mistake in `scope` cannot give the response of one user to another user.

**Non-Goals:**

- Protection for custom adapters that call the store directly. They keep the behavior that they have.
- Protection against an operator who can read the table. The table also contains the responses.

## Decisions

### 1. The stored key is a hash with a prefix

A new internal module, `packages/core/src/request-identity.js`, makes both strings:

```text
scope       = [method, path, user or null]
key         = "v2," + sha256(JSON([...scope, client key])), first 61 digits
fingerprint = "v2," + sha256(JSON([...scope, query, body hash])), first 61 digits
```

The body hash is the result of `generateFingerprint`, which does not change. JSON keeps the borders between the values clear. `null` for a request without a user cannot be equal to a user, because a user is always text there.

Reasons:

- The result always has 64 characters: the prefix and the first 61 hexadecimal digits (244 bits) of the hash. Before version 2.0.4 of the MySQL store, its guide gave `fingerprint` the type `VARCHAR(64)`, and the store does not change a table that exists. A longer value causes an error there, or MySQL cuts it.
- The comma makes the stored key an invalid client key. A client thus cannot select a record through the fallback of decision 5.
- The prefix also keeps the new fingerprints apart from the old ones, which are 16 hexadecimal digits. A lookup thus never finds an old record through a new fingerprint.
- SHA-256 is necessary because the client controls the path and the key. A collision in xxHash64 is practical to compute, and here it gives the response of a different user.

The body hash stays xxHash64. A collision there has an effect only in one scope, as it has now.

Alternatives:

- **Hash of the scope, then the client key in clear text** (the earlier plan). An operator can find a record by the client key, but the stored key has up to 320 characters. Each MySQL user must then change the table before the upgrade.
- **A `scope` column.** An operator can list the records of a user. It needs a migration in each store, a new argument in the store interface, and a new table in DynamoDB.
- **Only the fingerprint contains the path** (the proposal in #260). A key on a different path then gets a `422`, and a `422` still tells one user that the key of another user exists.

### 2. The path selects the operation, and the query is payload

A different path is a different operation. A different query string on the same path is most likely an error of the client, so it gets a visible `422`.

The earlier plan put the query in the scope. A client that adds a changing parameter to each retry, for example a time, then runs the handler two times without an error. With a `422`, the handler does not run again.

The adapters give the URL as the framework received it, and core removes the origin and separates the query. Core cuts the text and does not use `URL`, because `URL` normalizes the path.

| Adapter | URL                   | Request for `scope` |
| ------- | --------------------- | ------------------- |
| Hono    | `c.req.url`           | `c`                 |
| Express | `req.originalUrl`     | `req`               |
| Fastify | `request.originalUrl` | `request`           |
| Bun     | `req.url`             | `req`               |

In Express, `req.url` does not contain the prefix of a mounted router, so two mounts share an operation.

In Fastify, `request.url` is the result of `rewriteUrl`, so `/v1/orders` and `/v2/orders` can become the same path. Fastify 4.0.0 does not have `request.originalUrl`, and the adapter supports that version, so it needs a fallback there.

Two limits come from the frameworks. Hono removes the prefix of `app.mount()` from the URL before the inner application gets it (`app.route()` keeps it). `@hono/node-server` and Bun can change the percent encoding of the URL, and `@hono/node-server` does this for some values of the `Host` header only. Core cannot see the original text in these cases.

The host is not part of the identity, because a retry can arrive through a different proxy. An application that separates tenants by host, or services that share one table, must return this in `scope`.

### 3. Core calls the scope function

`FlowRequest` gets two properties: `url`, and `source`, the object that `scope` receives. Core calls `scope` in `begin`, after the check of the key and before it reads the body. An adapter contains no logic for the scope, as the rule in `ARCHITECTURE.md` requires.

`scope` must be synchronous. In Hono, Express and Fastify, authentication runs before the middleware and leaves its result on the request. A synchronous call also keeps the rule that `begin` waits only for the body.

In Bun, the wrapper is the route handler, so no middleware runs before it. The application puts an outer function around it, which verifies the user and saves the result in a `WeakMap` with the request as the key. `scope` reads the result from there. The documentation shows this, so that no user reads the user from a header that nothing verified.

`IdempotencyOptions` gets a type parameter for the request, with the default `any`. Each adapter sets it, so that an editor knows the argument of `scope`.

### 4. A failed scope refuses the request

The earlier plan used the path alone if `scope` failed. One user can then get the response of another user, exactly when the authentication has a problem.

Now a failure gives a `503` with the type `https://js.idempot.dev/problems#scope-unavailable`. The request did not claim the key and the handler did not run, so a retry is safe. The status is the same as for an unavailable store. A `500` does not tell the client that a retry is safe, and #264 excludes it.

`undefined` is the only value for "no user". `null` and an empty string are more often a missing value than a decision. `NaN` and integers above the safe limit are not valid, because different users can become the same text. `FailureLog` logs a repeated cause only once, and a valid result calls `reset()`, so that a later failure is logged again.

The response has the title `Request scope is unavailable`, a `detail` without the cause, `status`, `instance` and `retryable`. It has no `idempotency_key`, as the response for an unavailable store.

### 5. An old record applies if the operation has no record

After a lookup without a record for the new key, the flow does a second lookup with the client key and the body hash. It calls `reconcileLookup` with the client key first, because a store can read the two indexes at different times. Then it uses only the `byKey` record, with the rules of the earlier version. An old record that cannot be replayed gives the `409` that it gives now. Without this rule, the claim of the new key succeeds and the handler runs again.

The second lookup comes before the check for a new record with the same payload and a different key. If it came after, a retry of an old request could get the `409` of that check and not its replay.

The flow ignores an old record with the same payload and a different key. Old records have no path, so this match can be the false `409` of #260.

The replay applies also if the application sets `scope`, although an old record does not say which user it belongs to. The alternative is a `409` for each request with a user. It protects the response, but the correct user then also gets a `409` until the record expires. The risk is the same as before the upgrade, it ends when the old records expire, and an application can delete them first.

The second lookup also reads an old record with a different key but the same body. If such a record is damaged, so that the store cannot read it, the client gets the `503` for the store until the record expires. This is the behavior of the earlier version too. The lookup cannot omit the fingerprint, because a store can find the correct record only by its fingerprint.

The fallback does not make it safe to run old and new servers together. If each gets the same request at the same moment, they claim different keys and both handlers run.

There is no option for the fallback. A later major release removes it.

Alternative: no fallback, and a note in the release. A retry during the upgrade then runs the handler a second time without an error, for example a second payment.

### 6. Two releases

`AGENTS.md` requires a release of the core interface before an adapter uses it. In the first release, `url` is optional. Without it, the flow uses the old identity, so the published adapters do not change.

If an application sets `scope` and the adapter gives no `url`, core refuses the request as in decision 4. An application thus cannot believe that it separates users when it does not. The documentation of `scope` arrives with the second release, which also makes `url` mandatory.

`multi-semantic-release` selects the commits of a package by its directory, and the shared adapter tests are in `packages/core`. The breaking commits thus contain no file of core, so that core does not get a major release.

## Risks / Trade-offs

- [`scope` returns `undefined` because the authentication did not run, for example `req.user?.id`] → The documentation shows a function that throws if a user is mandatory, and says that authentication must run first.
- [A client that changes the path between retries runs the handler two times, for example with a slash at the end] → The documentation says that a retry must use the same URL.
- [A client that changes the query between retries gets a `422`, and now it gets a replay] → The release notes and the upgrade note name this case.
- [The application adds `scope` after the upgrade, or changes what it returns. The stored records have a different identity, so a retry runs the handler again] → The upgrade note tells users to set `scope` in the same deployment as the upgrade, and to expect this for `ttlMs` after each later change. A fallback to the record without a user is not safe, because it can belong to a different user.
- [The user is not stable, for example a token that changes] → A retry then runs the handler again. The documentation requires a stable identifier and tells users not to use a token.
- [Old records have no user, so one user can still get the response of another user until those records expire] → The upgrade note says how to delete the old records first, and that a retry of a deleted record runs the handler again.
- [A custom adapter or an older service still writes records with the raw key to the same table. The fallback cannot tell them from old records] → The risk above ends `ttlMs` after the last of them stops. The upgrade note tells users to give them a different table or prefix.
- [After the upgrade, a new key with the payload of an old record runs the handler. Now it gets a `409`] → The upgrade note names this case. It ends when the old records expire.
- [Two applications in Hono `app.mount()` share an operation] → The Hono page tells users to put the middleware on the outer application, or to return the prefix in `scope`.
- [Old and new servers run at the same time during a deployment. An old server does not find a new record, so a retry on it runs the handler again. Two requests at the same moment, one on each version, also run it two times] → The upgrade note tells users to stop the old servers first if a second execution is not acceptable.
- [A successful second lookup lowers the failure rate of the circuit breaker. If a store can read but not write, the rate of new requests falls from 50% to 33%, so a custom `errorThresholdPercentage` from 34 to 49 no longer opens the circuit. The default of 50 does not open it in either case] → The client still gets a `503` and the handler does not run. The upgrade note names this case. The alternative is to count both lookups as one operation. Both then share one `timeoutMs`, and a slow store that works now gives a `503`.
- [Each new request needs a second lookup until the fallback is removed] → Measure it with the benchmark and put the result in the pull request.
- [An operator cannot find a record by the client key] → The store pages say this. Log entries of the flow contain the client key. The stores put the stored key in the error for a lost claim, so the flow adds the client key and `instance` to the entry for a response that it cannot save.

## Migration Plan

1. Release core with the optional interface. Applications see no change.
2. Release the adapters as a major version, with an upgrade note in the configuration guide.
3. Users upgrade without a change to a table. Old records apply until they expire, at most `ttlMs` after the last old server saved one.
4. Rollback: an earlier version does not find new records. A retry of a request that a new server processed then runs the handler again. The upgrade note says this.
