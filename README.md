# idempot

Idempotency middleware for Hono, Express, and Fastify.

## Features

- Implements the IETF draft [draft-ietf-httpapi-idempotency-key-header-07](https://datatracker.ietf.org/doc/html/draft-ietf-httpapi-idempotency-key-header-07). 13 of the 49 scenarios in the published spec suite are traced to the draft; the other 36 cover behaviour it leaves open, such as recording and replaying responses
- Request fingerprinting for conflict detection
- Built-in resilience: retries, timeouts, circuit breaker
- Modular packages reduce install time and dependencies

## TypeScript Support

This library uses JavaScript with JSDoc comments for type information. Each package ships `.d.ts` declaration files generated from the JSDoc-annotated source.
TypeScript picks them up automatically via the `types` field in each `package.json`.

```typescript
import { idempotency } from "@idempot/hono-middleware";
```

The declarations are generated at publish time to ensure types match the published version.

## Supported Runtimes, Frameworks, and Stores

| Category       | Options                                                             |
| -------------- | ------------------------------------------------------------------- |
| **Runtimes**   | Node.js, Bun (Lambda & Cloudflare Workers planned)                  |
| **Frameworks** | Express, Hono, Fastify, Bun Server                                  |
| **Stores**     | Redis, PostgreSQL, MySQL, SQLite (DynamoDB & Cloudflare KV planned) |

## Response Headers

Duplicate requests return cached responses with `x-idempotent-replayed: true`.

## Error Responses (RFC 9457)

Error responses follow [RFC 9457](https://datatracker.ietf.org/doc/html/rfc9457) (Problem Details for HTTP APIs) and include:

- `type` - URI identifying the problem type
- `title` - Short human-readable summary
- `detail` - Detailed explanation
- `status` - HTTP status code
- `instance` - Unique identifier for this error occurrence
- `retryable` - Whether retrying might succeed
- `idempotency_key` - The idempotency key from the request (when applicable)

### Content Negotiation

The middleware supports content negotiation via the `Accept` header:

**Default (application/problem+json):**

```bash
curl -X POST http://localhost:3000/orders \
  -H "Content-Type: application/json" \
  -d '{"item": "widget"}'
```

Response:

```json
{
  "type": "https://datatracker.ietf.org/doc/html/draft-ietf-httpapi-idempotency-key-header-07#section-2.1",
  "title": "Idempotency-Key is missing",
  "detail": "This operation is idempotent and it requires correct usage of Idempotency Key.",
  "status": 400,
  "instance": "urn:uuid:550e8400-e29b-41d4-a716-446655440000",
  "retryable": false
}
```

**Markdown format (for AI agents):**

```bash
curl -X POST http://localhost:3000/orders \
  -H "Accept: text/markdown" \
  -H "Content-Type: application/json" \
  -d '{"item": "widget"}'
```

Response:

```markdown
---
type: "https://datatracker.ietf.org/doc/html/draft-ietf-httpapi-idempotency-key-header-07#section-2.1"
status: 400
instance: "urn:uuid:550e8400-e29b-41d4-a716-446655440000"
retryable: false
---

# Idempotency-Key is missing

## What Happened

This operation is idempotent and it requires correct usage of Idempotency Key.

## What You Should Do

**Correct the issue.** This error requires changes to your request. Do not retry with the same idempotency key until the issue is resolved.
```

The markdown format includes YAML frontmatter with all error fields and human-readable guidance for AI agents.

## Quick Start

```bash
npm install @idempot/hono-middleware @idempot/sqlite-store
```

```javascript
import { Hono } from "hono";
import { idempotency } from "@idempot/hono-middleware";
import { SqliteIdempotencyStore } from "@idempot/sqlite-store";

const app = new Hono();
const store = new SqliteIdempotencyStore({ path: ":memory:" });

app.post("/orders", idempotency({ store }), async (c) => {
  return c.json({ id: "order-123" }, 201);
});
```

## Configuration

The middleware accepts an options object with the following properties:

| Option           | Type               | Default               | Description                                                                                                                                                                             |
| ---------------- | ------------------ | --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `store`          | `IdempotencyStore` | required              | Storage backend (Redis, PostgreSQL, MySQL, SQLite)                                                                                                                                      |
| `required`       | `boolean`          | `true`                | Whether the `Idempotency-Key` header is required                                                                                                                                        |
| `ttlMs`          | `number`           | `86400000` (24 hours) | Time in milliseconds that a saved response is available for replay                                                                                                                      |
| `lockTtlMs`      | `number`           | `900000` (15 minutes) | Time in milliseconds that a request in progress holds its key. If a handler runs longer, a retry can run it again                                                                       |
| `minKeyLength`   | `number`           | `21`                  | Minimum length for idempotency keys                                                                                                                                                     |
| `maxKeyLength`   | `number`           | `255`                 | Maximum length for idempotency keys                                                                                                                                                     |
| `excludeFields`  | `string[]`         | `[]`                  | Body fields to exclude from request fingerprint                                                                                                                                         |
| `scope`          | `Function`         | `undefined`           | Gives the user of a request, so that two users with the same key cannot get the response of each other. See [Separate users](https://js.idempot.dev/guide/configuration#separate-users) |
| `resilience`     | `object`           | see below             | Circuit breaker and retry configuration                                                                                                                                                 |
| `retryAfterMs`   | `number \| false`  | `1000`                | Wait time in the `Retry-After` header of the `409` response for a request in progress. `false` removes the header                                                                       |
| `errorFormatter` | `Function`         | `undefined`           | Transform RFC 9457 problem details into a custom error response body. Only applied to JSON responses; markdown responses remain unchanged.                                              |

**Resilience options:**

| Option                     | Type     | Default | Description                                                                 |
| -------------------------- | -------- | ------- | --------------------------------------------------------------------------- |
| `timeoutMs`                | `number` | `500`   | Timeout per store operation, including all lookup attempts and delays       |
| `maxRetries`               | `number` | `3`     | Maximum lookup attempts, including the first. 0 and 1 both give one attempt |
| `retryDelayMs`             | `number` | `100`   | Delay between retries                                                       |
| `errorThresholdPercentage` | `number` | `50`    | Error rate to trigger circuit breaker                                       |
| `resetTimeoutMs`           | `number` | `30000` | Time before testing recovery                                                |
| `volumeThreshold`          | `number` | `10`    | Minimum requests before circuit can open                                    |

**Example with custom configuration:**

```javascript
app.post(
  "/orders",
  idempotency({
    store,
    ttlMs: 7 * 24 * 60 * 60 * 1000, // 7 days
    excludeFields: ["timestamp", "$.metadata.requestId"],
    resilience: {
      timeoutMs: 1000,
      maxRetries: 5
    }
  }),
  handler
);
```

**Custom error response format:**

Use `errorFormatter` to make idempotency error responses match your API's existing error structure. The function receives the full RFC 9457 problem object and returns your custom response body. Only JSON responses are transformed; `text/markdown` responses continue to use the raw RFC 9457 fields. The function must be synchronous. If it fails, the client gets the RFC 9457 response.

```javascript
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

Monitor circuit breaker state:

```javascript
const middleware = idempotency({ store });
console.log(middleware.circuit.opened); // true while the circuit rejects store operations
```

The `opened`, `closed` and `halfOpen` properties give the state. The `stats` property gives the counts and latencies.

See the [full configuration guide](https://js.idempot.dev/guide/configuration) for detailed documentation.

## Examples

See the `examples/` directory for complete examples.

## Changelog

See [GitHub Releases](https://github.com/idempot-dev/idempot-js/releases) for the changelog.

## License

BSD-3
