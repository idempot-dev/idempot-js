---
title: Core API Reference - idempot-js
description: Reference for @idempot/core, the package that framework adapters and storage backends use. Lists the store interface, its rules, and the exported functions.
---

# Core API

`@idempot/core` contains the idempotency logic that the framework adapters and the stores share. Applications do not use it directly. For an application, install a framework adapter and a store: see [Installation](/guide/installation).

Use this page to write a store. To add support for a framework, contribute an adapter to idempot-js: see [Adding a New Framework Adapter](https://github.com/idempot-dev/idempot-js/blob/main/ARCHITECTURE.md#adding-a-new-framework-adapter). Open an issue first. The package has no middleware of its own. Each adapter exports its own `idempotency()` function.

## Store interface

A store is an object with these methods:

```typescript
interface IdempotencyStore {
  lookup(
    key: string,
    fingerprint: string
  ): Promise<{
    byKey: IdempotencyRecord | null;
    byFingerprint: IdempotencyRecord | null;
  }>;

  startProcessing(
    key: string,
    fingerprint: string,
    ttlMs: number,
    lock?: { lockTtlMs: number }
  ): Promise<unknown>;

  complete(
    key: string,
    response: {
      status: number;
      headers: Record<string, string>;
      body: string;
    },
    claimed?: { claim: unknown; ttlMs: number }
  ): Promise<void>;

  close(): Promise<void>;
}

interface IdempotencyRecord {
  key: string;
  fingerprint: string;
  status: "processing" | "complete";
  response?: {
    status: number;
    headers: Record<string, string>;
    body: string;
  };
  expiresAt: number; // Unix time in milliseconds
}
```

### `lookup`

Finds the record of a key, and a record with the same fingerprint.

- It does not return a record that expired. A store can round the time to live up to the next second.
- It rejects if it cannot read a record. A failed read must not look like a key without a record.

### `startProcessing`

Claims a key. A key is free if it has no record, or if its record expired.

- If many callers claim a free key at the same time, exactly one succeeds.
- All other claims reject with `IdempotencyKeyExistsError` and change nothing.
- With `lockTtlMs`, the claim holds the key for that time, and the call returns the claim. The claim can be any value except `undefined`. The caller gives it to `complete` and does not read it. `lockTtlMs` is not more than `ttlMs`.
- A store can ignore `lockTtlMs`. The claim then holds the key for `ttlMs`, and the call must return `undefined`.

If you wrap a store in another object, pass all arguments of each call and return its result. If the wrapper drops the claim, the response is available only for the time in `lockTtlMs`.

### `complete`

Saves the response of a claimed key.

The middleware gives `claimed` if `startProcessing` returned a claim. These rules then apply:

- The response is available for `ttlMs` from this call.
- If another caller claimed the key, or if the key has no record, the call changes nothing and rejects with `IdempotencyClaimLostError`. The check and the write must be one atomic operation.
- If the time of the claim ended but no other caller claimed the key, the call can save the response or reject with `IdempotencyClaimLostError`.
- If a driver sends the same write again, the call succeeds.

Without `claimed`, these rules apply:

- The record keeps the expiry time of its claim.
- It rejects if the key has no record.
- A second call with the same response succeeds.
- If the record expired, the call can succeed or reject. `lookup` does not return the response in either case.
- It does not make sure that the caller still owns the claim. If another caller claimed the key after the record expired, a late call can replace the response of that caller.

### `close`

Closes the store. The adapters do not call it.

### Report a claimed key

`startProcessing` must reject with the error class from `@idempot/core`:

```javascript
import { IdempotencyKeyExistsError } from "@idempot/core";

throw new IdempotencyKeyExistsError(`Idempotency key already exists: ${key}`, {
  cause: error
});
```

The request flow in core finds this error with `instanceof`, so the store and the adapter must load the same copy of `@idempot/core`. For all other errors from `startProcessing`, the adapter returns a `503` response.

### Report a lost claim

`complete` must reject with `IdempotencyClaimLostError` from `@idempot/core` if the caller no longer holds the claim. The client still gets the response of the handler, and the middleware logs the error. The circuit breaker does not count this error as a failure of the store.

The [SQLite store](https://github.com/idempot-dev/idempot-js/blob/main/packages/stores/sqlite/index.js) is a complete example. The shared tests in [`store-adapter-suite.js`](https://github.com/idempot-dev/idempot-js/blob/main/packages/core/tests/store-adapter-suite.js) check the rules on this page.

## Adapter functions

The module [`request-flow.js`](https://github.com/idempot-dev/idempot-js/blob/main/packages/core/src/request-flow.js) shows how these functions work together.

### Options

| Export                                | Description                                                                                                                                                                                                                                                                                             |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `defaultOptions`                      | The default value of each option. The default `store` is `null`.                                                                                                                                                                                                                                        |
| `applyDefaults(defaults, options)`    | Returns the options, with the default for each option that is missing or `undefined`.                                                                                                                                                                                                                   |
| `validateIdempotencyOptions(options)` | Throws if an option is unknown or invalid. It does not throw if `store` is `undefined`. It accepts `scope`, but does not apply it. The adapters of idempot-js apply it in the request flow. If your adapter calls the store itself, reject `scope`: if not, users can get the responses of other users. |
| `validateExcludeFields(fields)`       | Throws if `fields` is not a valid `excludeFields` value.                                                                                                                                                                                                                                                |

For the options and their defaults, see [Configuration](/guide/configuration#configuration-options).

### Request

| Export                                      | Description                                                                                                                                                                                                                                                         |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `shouldProcessRequest(method)`              | Returns `true` for `POST` and `PATCH`.                                                                                                                                                                                                                              |
| `validateIdempotencyKey(key, options?)`     | Checks the length of the key and rejects commas. `options` accepts `minKeyLength` and `maxKeyLength`. Returns `{ valid, error? }`.                                                                                                                                  |
| `generateFingerprint(body, excludeFields?)` | Returns a promise for the xxHash64 hash of the body, which can be a string or bytes. Bytes that are valid UTF-8 give the same hash as the string. For a JSON body, it removes the excluded fields and sorts the keys first. It does not use the method or the path. |

### Lookup result

These functions use the result of `lookup`.

`reconcileLookup`, `checkLookupConflicts`, `getCachedResponse`, `conflictErrorResponse` and `IDEMPOTENCY_KEY_PROCESSING_MESSAGE` are deprecated. The next major version of `@idempot/core` removes them. They have no replacement: use one of the framework adapters of idempot-js.

| Export                                           | Description                                                                                                                                                                                                                                                                                                                                         |
| ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `reconcileLookup(lookup, key)`                   | Deprecated. Sets `byKey` to the `byFingerprint` record if `byKey` is empty and that record has the same key. Call it before the functions below.                                                                                                                                                                                                    |
| `checkLookupConflicts(lookup, key, fingerprint)` | Deprecated. Returns `{ conflict, status?, error? }`. The status is `409` or `422`.                                                                                                                                                                                                                                                                  |
| `getCachedResponse(lookup)`                      | Deprecated. Returns the saved response of a complete record, or `null`. Call `checkLookupConflicts` first, because this function does not compare the payloads.                                                                                                                                                                                     |
| `prepareCachedResponse(cached)`                  | Returns `{ status, headers, body, text?, isSentBody }` for a replay. The headers have no `Set-Cookie`, and they have `x-idempotent-replayed: true`. `body` has the bytes, or `null` if the status does not allow a body. `text` is the body as a string, if the store has it as text. `isSentBody` is `false` for a record from an earlier version. |
| `isSetCookieHeader(name)`                        | Returns `true` if the header name is `Set-Cookie`, in any letter case.                                                                                                                                                                                                                                                                              |
| `IDEMPOTENCY_KEY_PROCESSING_MESSAGE`             | Deprecated. The error text for a key that another request is processing. `conflictErrorResponse` gives a retryable response only for this text.                                                                                                                                                                                                     |

### Response to save

| Export                                             | Description                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `prepareStoredResponse({ status, headers, body })` | Returns the response to give to `complete`. `body` is a `Uint8Array` or an `ArrayBuffer`. The function removes `Set-Cookie`, makes a string from each header value, and saves the body as text or base64. It joins the values of a repeated header with `", "`.                                                                                                                                                                                   |
| `captureNodeResponse(res, getHeaders?, onEnd?)`    | Records what a handler writes to a Node `ServerResponse`. Call it before the handler. When the handler ends the response, it calls `onEnd({ status, headers, body })` one time. If the client disconnected first, it does not call `onEnd` for a 5xx status, for a body shorter than its `Content-Length`, or for an HTTP/1 request that did not arrive in full. It also returns a function that returns the same object after the response ends. |

### Resilience

`withResilience(store, options?)` adds a timeout, retries, and a circuit breaker to a store. It returns `{ store, circuit }`. `store` has the same interface as the original store, and `circuit` is the circuit breaker. The type of `circuit` is `IdempotencyCircuit`.

Only `lookup` is retried. A second try of a write can report a false conflict if the first try was successful but its result was lost. For the options, see [Resilience Options](/guide/configuration#resilience-options).

A failed `lookup` or `startProcessing` is logged with `console.error`. A failed `complete` is not logged: the caller must do that. Use `toLoggable(error)` for the log. It returns a copy with only the message, the stack, the `code`, the `errno` and the `cause`, because the errors of a database client can contain secrets. If the message is an object, or a thrown object or function has no message, the copy has a fixed message. A thrown primitive value, such as a string, is returned unchanged.

### Error responses

These functions return an [RFC 9457](https://datatracker.ietf.org/doc/html/rfc9457) problem object. The adapter sends it. For the fields and the error types, see the [Error Reference](/reference/errors).

| Export                                          | Description                                                                                    |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `missingKeyResponse(options)`                   | The request has no `Idempotency-Key` header.                                                   |
| `keyValidationErrorResponse(error, options)`    | The key is invalid. `error` is the text from `validateIdempotencyKey`.                         |
| `conflictErrorResponse(status, error, options)` | Deprecated. The request has a conflict. `status` and `error` come from `checkLookupConflicts`. |
| `storeUnavailableResponse(options)`             | The store failed or the circuit breaker is open.                                               |

`options.instance` is a unique URI for the error. `missingKeyResponse`, `keyValidationErrorResponse` and `storeUnavailableResponse` also use `options.status`, the HTTP status code. `keyValidationErrorResponse` and `conflictErrorResponse` accept `options.idempotencyKey`.

### Response format

| Export                               | Description                                                                                    |
| ------------------------------------ | ---------------------------------------------------------------------------------------------- |
| `selectResponseFormat(acceptHeader)` | Returns the media type for an error response. The default is `application/problem+json`.       |
| `parseAcceptHeader(acceptHeader)`    | Returns a list of `{ type, q }`, with the highest `q` first. The types are in lower case.      |
| `SUPPORTED_FORMATS`                  | The supported media types: `application/problem+json`, `application/json` and `text/markdown`. |
| `formatAsMarkdown(problem)`          | Converts a problem object to Markdown with YAML frontmatter.                                   |

## Types

The package exports the types `IdempotencyStore`, `IdempotencyRecord`, `IdempotencyOptions`, `ResilienceOptions` and `IdempotencyCircuit`. In JavaScript, import them with JSDoc:

```javascript
/** @typedef {import("@idempot/core").IdempotencyStore} IdempotencyStore */

/** @implements {IdempotencyStore} */
export class MyStore {
  // ...
}
```

`IdempotencyOptions` requires a `store`. For settings without a store, for example to share them between adapters, use `Partial<IdempotencyOptions>`.

The paths `@idempot/core/request-flow`, `@idempot/core/sql-store`, `@idempot/core/store-claim` and `@idempot/core/store-setup` are internal. They can change in each release, so do not import them.
