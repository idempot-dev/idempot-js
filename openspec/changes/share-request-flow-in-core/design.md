# Design

## Context

See `proposal.md` for the motivation. These facts limit the design:

- The four copies make the same decisions in the same order. They differ in how they read the request, send a response and capture the response of the handler.
- Hono and Bun read the body from a stream, and only after the key is valid. Express and Fastify use the value of `body` at that time. It is empty if the middleware runs before the body parser.
- Hono and Bun can wait for the handler. Express calls `next()`, and Fastify returns from its hook before the handler runs.
- Fastify replays a response through its `onSend` hooks. For this, `sendCachedResponse` needs the fields `text` and `isSentBody` of `prepareCachedResponse`.
- Each published adapter depends on one exact version of core. For example, `@idempot/express-middleware` 1.3.17 depends on `@idempot/core` 1.6.0 (`npm view`, 2026-12-25).
- A `refactor` commit does not cause a release (`release.config.cjs`).

## Goals / Non-Goals

**Goals:**

- A change to the protocol is one edit in core.
- An adapter does not contain the names `idempotency-key` and `accept`, a status code of the flow, or a call to the store. Fastify keeps its list of body headers for the replay.
- The interface can change while the five dependent issues are in work.

**Non-Goals:**

- One function that sends responses for all frameworks.
- Fewer exports from `@idempot/core`.

## Decisions

### 1. Core returns an outcome, and the adapter acts on it

```js
const { begin, circuit } = createRequestFlow(options);

const answer = begin({
  method, // string
  getHeader, // (lowercase name) => string | undefined
  readBody // () => string | Promise<string>
});
const outcome = "kind" in answer ? answer : await answer;
```

`begin` gives a promise only if it needs the body. For a request that passes through, and for a missing or invalid key, it gives the outcome itself. Express must act on such an outcome without an `await`. While a middleware waits, Express lets the body flow to listeners that earlier middleware added, and a later body parser then fails or finds no body. The current Express adapter calls `next()` immediately for a request that passes through, so an `await` is a change for clients. Hono, Bun and Fastify can always use `await`. Express must not find the promise with `instanceof`, because an application can replace the global `Promise`.

`createRequestFlow` applies the defaults, checks the options and adds the resilience to the store. It throws the same errors in the same order as the adapters do now. `begin` returns one of these outcomes:

| `kind`    | Other fields                | What the adapter does                                              |
| --------- | --------------------------- | ------------------------------------------------------------------ |
| `pass`    | none                        | Calls the handler without idempotency.                             |
| `problem` | `status`, `headers`, `body` | Sends the problem response.                                        |
| `replay`  | `response`                  | Sends the result of `prepareCachedResponse`.                       |
| `run`     | `complete(response)`        | Calls the handler, then gives its captured response to `complete`. |

`response` is the prepared response with `status`, `headers`, `body`, `text` and `isSentBody`, not the stored record. The adapters must not call `prepareCachedResponse` again: a second call has no encoding marker, so it breaks a binary body. The `sendCachedResponse` functions of Express and Fastify change to accept the prepared response.

#382 proposes three results, with one `respond` result for problems and replays. This design splits it, because the adapters send the two in different ways. For example, Fastify holds back the output of the hooks for a replay, but not for a problem.

Alternatives:

- **Core calls the handler through a callback.** Express and Fastify cannot wait for the handler, so core needs a second path for them.
- **Share only small helpers**, for example for the problem responses. The order of the steps stays in four files, and most of the dependent issues change that order or its inputs.
- **Keep the copies.** The shared suite finds differences, but each change still needs four edits. No recorded reason supports this option.

### 2. The adapter gives functions for the headers and the body

Core asks for the headers that it needs, so the header names are only in core. Core calls `readBody` at most one time, and only after the key is valid. Thus Hono and Bun still do not read the body of a request that passes through or has an invalid key.

If `readBody` rejects, `begin` rejects with the same error. The framework then handles it, as it does now.

Bun creates the request again for the handler, so its `readBody` function keeps the text that it read.

Express and Fastify keep their conversion of the body to text: a string stays the same, an object becomes JSON, and a falsy value becomes an empty string. A different text changes the fingerprint, and then a retry for an existing record gets a `422`.

### 3. A problem body stays an object until the framework sends it

For the two JSON formats, `body` is the problem object. For Markdown, it is a string. `headers` contains the content type.

Core does not serialize the JSON, because the frameworks let an application change that step. Express applies `json spaces`, and Fastify runs `preSerialization` hooks and response schemas only for objects. A string from core changes the response for those applications.

`headers` is a map and not a single content type, because #262 adds `Retry-After` to one of these responses.

### 4. `complete` does not reject

`complete` prepares the response, saves it and logs a failure with `toLoggable`. The client already has its response or gets it next, so an adapter can do nothing about the error. Express and Fastify call it from an event, where nothing handles a rejection.

This changes one failure in Hono and Bun. They now call `prepareStoredResponse` outside the `try` block, so an error there replaces the response of the handler. An example is `ERR_STRING_TOO_LONG` for a body of 600 MB. After the move, `complete` logs this error, and the client gets the response of the handler. Express and Fastify already do this.

The adapter still captures the response, and it still decides when to call `complete`:

- Hono and Bun must await `complete` before they return the response. If they do not, a client that retries immediately can get a `409` and not the replay.
- Express and Fastify give `captureNodeResponse` a callback that calls `complete`. `captureNodeResponse` calls it after the handler ends the response. After a disconnect, it does not call it if the response is possibly broken. The record then stays in progress, as it does now.
- The callback of Fastify converts the headers before it calls `complete`. An error in this conversion must not leave the callback.
- Fastify keeps the conversion of each header value to a string. Express keeps an array for a repeated header.

### 5. The module has an internal subpath

`@idempot/core/request-flow` is an entry in the export map, and the documentation tells readers not to import it. `@idempot/core/store-setup` is the precedent. The exact dependency version makes this safe: an adapter always gets the core that it was published with.

A change to this interface must have the type `feat` or `fix`, and core must be released before the adapters use the change. The tests in CI use the source of the workspace, so they do not find an adapter that needs a newer core than the published one.

The subpath and the main entry load the same `errors.js`. Thus `instanceof IdempotencyKeyExistsError` still works for an error from a store.

The alternative is an export from the main entry. Then each change to the outcome for one of the five issues can break a custom adapter.

### 6. The decision goes into `ARCHITECTURE.md`

A new part of "Key Design Decisions" gives the decision, its reason and the rule for adapters. It says that this replaces KTD5. The repository has no directory for decision records, and one decision does not need one.

This design describes the interface and the order of the adapter changes. It replaces the separate issue that #382 asks for.

## Risks / Trade-offs

- [The move changes a response that no test pins] → Task group 1 pins the behavior first. The new tests must pass without edits after each adapter moves, except the test for the intended change in Hono and Bun.
- [An adapter release imports a subpath that the published core does not have] → The commit that adds the subpath has the type `feat(core)`, so core gets a release. That pull request merges, and the release is on npm, before an adapter pull request merges.
- [An error in core now affects all four adapters] → The shared suite runs against each adapter, and the module has its own unit tests.
- [Custom adapters lose their example, because `docs/reference/core.md` points to the Hono adapter] → The page points to `request-flow.js`, which uses the same exported functions.
- [Conflicts with open work] → See the migration plan.

## Migration Plan

The work is a stack of four draft pull requests, and one fix of core before the last one. The maintainer approved the stack on 2026-12-24 and the fix on 2026-12-25.

1. **Tests:** pin the current behavior (task group 1).
2. **Core:** the module, the subpath, the decision and these planning artifacts (task group 2).
3. **Hono and Bun** (task group 3).
4. **Express and Fastify** (task group 4). The review of this group found that Express needs an immediate outcome, so a fix of core (task 2.6) comes first.

The adapter commits have the type `refactor`, so they cause no release. The moved code ships with the next release of the adapter or of core, because a core release also releases the packages that depend on it. This delay is acceptable: clients see no difference.

Each adapter has its own commit, so a revert of one adapter does not affect the others. Stored records do not change, so old and new versions can run at the same time.

Three other items must adapt to this change:

- #154 adds an `errorFormatter` option in four adapters. If it merges before task group 2, the request flow must include the option. If it merges later, it needs one edit in core.
- #82 edits the Fastify adapter. If it is still open after group 4, it must be rebased on the request flow.
- The change `replay-header-allowlist` has a task for each adapter (2.1 to 2.4). After this change, one edit in `complete` replaces them.
