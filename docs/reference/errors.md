---
title: Error Reference - idempot-js
description: Complete reference for RFC 9457 compliant error responses including all error types, field descriptions, and examples.
---

# Error Reference

idempot-js returns [RFC 9457](https://datatracker.ietf.org/doc/html/rfc9457) compliant error responses for all error conditions. This standard format makes errors machine-readable and provides clear guidance for both human developers and AI agents.

## Response Format

All error responses include these fields:

| Field             | Type      | Description                                            |
| ----------------- | --------- | ------------------------------------------------------ |
| `type`            | `string`  | URI identifying the error type                         |
| `title`           | `string`  | Short, human-readable summary                          |
| `detail`          | `string`  | Detailed explanation of what happened                  |
| `status`          | `number`  | HTTP status code                                       |
| `instance`        | `string`  | Unique identifier for this error occurrence (UUID)     |
| `retryable`       | `boolean` | Whether retrying the request might succeed             |
| `idempotency_key` | `string`  | The idempotency key from the request (when applicable) |

### Instance ID

The `instance` field contains a unique identifier in the format `urn:uuid:<uuid>`. Use this when contacting support or debugging issues:

```json
{
  "instance": "urn:uuid:550e8400-e29b-41d4-a716-446655440000"
}
```

### Retryable Flag

The `retryable` field indicates whether the error might be transient:

- `retryable: true` - Wait and retry the request. Errors like concurrent processing (409) or store unavailability (503) may resolve on retry.
- `retryable: false` - Correct the issue before retrying. Errors like missing keys (400) or key reuse (422) require client-side changes.

## Error Types

### 400 Bad Request

**Missing Idempotency-Key**

Returned when the `Idempotency-Key` header is required but not provided.

```json
{
  "type": "https://datatracker.ietf.org/doc/html/draft-ietf-httpapi-idempotency-key-header-07#section-2.1",
  "title": "Idempotency-Key is missing",
  "detail": "This operation is idempotent and it requires correct usage of Idempotency Key.",
  "status": 400,
  "instance": "urn:uuid:abc123...",
  "retryable": false
}
```

**Invalid Key Format**

Returned when the key fails validation (too short, too long, or contains commas).

```json
{
  "type": "https://datatracker.ietf.org/doc/html/draft-ietf-httpapi-idempotency-key-header-07#section-2.1",
  "title": "Invalid Idempotency-Key",
  "detail": "Idempotency-Key must be between 21-255 characters",
  "status": 400,
  "instance": "urn:uuid:def456...",
  "retryable": false,
  "idempotency_key": "short"
}
```

**How to fix:**

- Generate keys using any of these libraries (21+ characters):
  - **UUID v4** - Universally unique identifier (36 characters)
  - **nanoid** - 21 characters by default, collision-resistant
  - **ULID** - Sortable, lexicographically ordered identifiers
- Ensure keys don't contain commas
- Keys must be between 21-255 characters

**Body Nested Too Deeply**

Returned when the JSON body has more nested levels than the runtime can process. The middleware does not claim the key, and the handler does not run.

```json
{
  "type": "https://js.idempot.dev/problems#body-nested-too-deeply",
  "title": "Request body is nested too deeply",
  "detail": "The request body has too many nested levels. Send a body with fewer levels.",
  "status": 400,
  "instance": "urn:uuid:efg321...",
  "retryable": false,
  "idempotency_key": "my-key-123"
}
```

The limit depends on the runtime and is not configurable. A body with 1000 nested levels is accepted.

**How to fix:**

- Send a body with fewer nested levels. The same idempotency key is still valid

### 409 Conflict

**Concurrent Request Processing**

Returned when a request for the same [operation](../guide/configuration.md#identity-of-an-operation) with the same idempotency key is already being processed.

```json
{
  "type": "https://datatracker.ietf.org/doc/html/draft-ietf-httpapi-idempotency-key-header-07#section-2.6",
  "title": "A request is outstanding for this Idempotency-Key",
  "detail": "A request with this idempotency key is already being processed",
  "status": 409,
  "instance": "urn:uuid:ghi789...",
  "retryable": true,
  "idempotency_key": "my-key-123"
}
```

**How to fix:**

- If the response has a [`Retry-After`](../guide/configuration.md#retry-after) header, wait for that number of seconds. If it does not, wait briefly
- Retry with the same idempotency key
- The first request will complete and be cached
- Subsequent retries will return the cached response

One case behaves differently. If the record for the key expired before the retry arrived, the claim reclaims the expired row and the retry is processed as a new request: the response is executed again and cached under the same key. No `409` is involved. See [Record Retention](../guide/configuration.md#record-retention) for the expiry policy.

If every retry returns this error, the stored record can be damaged, for example after a manual edit or a partial restore. The middleware then logs the warning `The idempotency record cannot be replayed:` with the `key`, the `status` of the record and the `instance` of the error response. The error continues until the record expires. The `key` in the log is the key that the client sent. The store contains a hash, so you cannot find the record by this key. If you delete the record, the next retry runs the handler again, so first make sure that the original request did not take effect.

**Fingerprint Conflict**

Returned when a different idempotency key was used for the same request payload, with the same method, path, query string and user.

```json
{
  "type": "https://datatracker.ietf.org/doc/html/draft-ietf-httpapi-idempotency-key-header-07#section-2.2",
  "title": "Fingerprint conflict",
  "detail": "This request was already processed with a different idempotency key",
  "status": 409,
  "instance": "urn:uuid:jkl012...",
  "retryable": false,
  "idempotency_key": "different-key"
}
```

**How to fix:**

- Use the same idempotency key for identical requests
- This prevents accidental duplicate processing
- If intentional, the response shows the original was already handled

### 422 Unprocessable Content

**Key Reuse with Different Payload**

Returned when an idempotency key is reused with a different request body or query string, for the same method, path and user.

```json
{
  "type": "https://datatracker.ietf.org/doc/html/draft-ietf-httpapi-idempotency-key-header-07#section-2.2",
  "title": "Idempotency-Key is already used",
  "detail": "Idempotency key reused with different request payload",
  "status": 422,
  "instance": "urn:uuid:mno345...",
  "retryable": false,
  "idempotency_key": "reused-key"
}
```

**How to fix:**

- Generate a new unique idempotency key for different requests
- For a retry, send the same body and the same query string as in the first request

### 503 Service Unavailable

**Store Unavailable**

Returned when the idempotency store is temporarily unavailable (circuit breaker open or connection failed).

```json
{
  "type": "https://js.idempot.dev/problems#store-unavailable",
  "title": "Service temporarily unavailable",
  "detail": "The idempotency store is temporarily unavailable. Please retry.",
  "status": 503,
  "instance": "urn:uuid:pqr678...",
  "retryable": true
}
```

**How to fix:**

- Wait and retry the request
- The circuit breaker will test recovery automatically
- Check store health (database connections, Redis availability, etc.)
- Find the cause in the server log, in an entry that starts with `Idempotency store lookup failed:` or `Idempotency store startProcessing failed:`. See [Failure Behavior](/guide/configuration#failure-behavior)

<a id="scope-unavailable"></a>

**Scope Unavailable**

Returned when the function [`scope`](../guide/configuration.md#separate-users) of the application throws an error or returns a value that is not valid. The middleware does not claim the key, and the handler does not run.

```json
{
  "type": "https://js.idempot.dev/problems#scope-unavailable",
  "title": "Request scope is unavailable",
  "detail": "The server cannot find the scope of the idempotency key. Please retry.",
  "status": 503,
  "instance": "urn:uuid:stu901...",
  "retryable": true
}
```

**How to fix:**

- As a client, wait and send the same request with the same idempotency key
- As an operator, find the cause in the server log, in an entry that starts with `Failed to find the scope of a request:`. The middleware logs a repeated cause one time, until `scope` gives a valid result

## Lost Claims

If a handler runs for longer than [`lockTtlMs`](../guide/configuration.md#lock-time), its request can lose the claim of the key. The store then rejects the response with `IdempotencyClaimLostError`, and the middleware logs it:

```
Failed to cache response: IdempotencyClaimLostError: Claim lost for key: ... { key: '...', instance: 'urn:uuid:...' }
```

The `key` at the end is the key that the client sent.

The client still gets the response, and the circuit breaker does not count the error. There are two causes:

- A retry claimed the key after the lock time, so the handler ran twice. Make sure that the second run did no harm.
- The record was removed after the lock time. Redis does this immediately, and the other stores do it during a lookup. The response is not saved, so the next retry runs the handler again.

To prevent both, increase `lockTtlMs`.

## Content Negotiation

Request different response formats using the `Accept` header.

The middleware follows the rules of [RFC 9110](https://www.rfc-editor.org/rfc/rfc9110.html#section-12.5.1) for weights and wildcards:

- The most specific entry gives the weight of a format. For example, `text/*;q=0.9, text/markdown;q=0.1` gives Markdown the weight 0.1.
- The weight 0 refuses a format. For example, `application/problem+json;q=0, */*` selects `application/json`.
- If formats have the same weight, the first entry in the header that has this weight and matches one of them decides. If it matches more than one of them, the order is `application/problem+json`, `application/json`, `text/markdown`.
- Other parameters have no effect. For example, `text/markdown;charset=iso-8859-1;q=0` refuses Markdown in each character set.

If the client accepts none of these formats, the default applies, as for a request without an `Accept` header.

### JSON Format

```bash
curl -X POST http://localhost:3000/orders \
  -H "Accept: application/json" \
  -H "Content-Type: application/json" \
  -d '{"item": "widget"}'
```

Returns `application/json` content type with the same body structure.

### Problem Details Format (Default)

```bash
curl -X POST http://localhost:3000/orders \
  -H "Accept: application/problem+json" \
  -H "Content-Type: application/json" \
  -d '{"item": "widget"}'
```

Returns `application/problem+json` content type (RFC 9457 standard).

### Markdown Format (AI-Friendly)

```bash
curl -X POST http://localhost:3000/orders \
  -H "Accept: text/markdown" \
  -H "Content-Type: application/json" \
  -d '{"item": "widget"}'
```

Returns `text/markdown` with YAML frontmatter containing all fields and human-readable guidance. Ideal for:

- AI agents parsing error responses
- Log analysis tools
- Documentation generation

## Type URIs

Error `type` URIs follow this pattern:

- **Spec errors:** `https://datatracker.ietf.org/doc/html/draft-ietf-httpapi-idempotency-key-header-07#section-X.Y`
- **Infrastructure errors:** `https://js.idempot.dev/problems#<error-name>`

The spec errors reference the IETF draft document. Infrastructure errors use the project's own URI space for implementation-specific issues. They link to [Problem types](/problems).

## Customizing Error Responses

Use the `errorFormatter` configuration option to transform the default RFC 9457 response into your API's own error format:

```javascript
import { idempotency } from "@idempot/hono-middleware";

app.post(
  "/orders",
  idempotency({
    store,
    errorFormatter: (problem) => ({
      error: problem.title,
      message: problem.detail,
      code: problem.status,
      requestId: problem.instance,
      docs: problem.type
    })
  }),
  handler
);
```

The `errorFormatter` receives the full problem object and returns the body that will be sent to the client. It only applies to JSON responses; `text/markdown` responses continue to use the raw RFC 9457 fields.

When `errorFormatter` is configured, JSON responses use `application/json` as the content type instead of `application/problem+json`.

Keep the link from `problem.type` in your format, because the Idempotency-Key draft recommends it. For this and the rules for the function, see [Custom Error Response Format](/guide/configuration#custom-error-response-format).

## Handling Errors

```javascript
const response = await fetch("/orders", {
  method: "POST",
  headers: {
    "Content-Type": "application/json",
    "Idempotency-Key": key
  },
  body: JSON.stringify(data)
});

if (!response.ok) {
  const error = await response.json();

  if (error.retryable) {
    // Wait and retry
    await delay(1000);
    return retryRequest();
  }

  // Log for debugging
  console.error(`Error ${error.status}: ${error.title}`, {
    instance: error.instance,
    detail: error.detail
  });

  throw new Error(error.detail);
}
```

## Debugging with Instance IDs

When reporting issues or debugging:

1. Capture the `instance` field from the error response
2. Include it in support requests
3. Use it to correlate logs across distributed systems
4. The UUID format ensures global uniqueness

Example support request:

> "We're seeing 409 errors for key `order-123`. Instance ID: `urn:uuid:550e8400-e29b-41d4-a716-446655440000`"
