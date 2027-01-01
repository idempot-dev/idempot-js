# @idempot/core

Core idempotency logic for framework adapters and storage backends.

## Usage

Install alongside a framework adapter:

```bash
npm install @idempot/hono-middleware @idempot/sqlite-store
```

```javascript
import { idempotency } from "@idempot/hono-middleware";
```

## For Package Maintainers

Framework adapters and storage backends depend on this package for:

- Request fingerprinting (`generateFingerprint`)
- Validation logic (`validateIdempotencyKey`, `validateIdempotencyOptions`)
- Resilience patterns (`withResilience`)
- Default configuration (`defaultOptions`)
- Store interface definition (`IdempotencyStore`)

The path `@idempot/core/request-flow` is internal. It has the request flow for the framework adapters of idempot-js. It can change in each release, so do not import it in your own code.

The path `@idempot/core/sql-store` is internal. It has the table definitions, the conversion of rows and the retry after a lock for the SQL stores of idempot-js. It can change in each release, so do not import it in your own code.

The path `@idempot/core/store-claim` is internal. It has the rules for a claim, for the stores of idempot-js. It can change in each release, so do not import it in your own code.

The path `@idempot/core/store-setup` is internal. The PostgreSQL, MySQL and Bun SQL stores use it for their table setup and their connection options. It can change in each release, so do not import it in your own code.

## TypeScript Support

This library uses JavaScript with JSDoc comments for type information. Each package ships `.d.ts` declaration files generated from the JSDoc-annotated source.
TypeScript picks them up automatically via the `types` field in each `package.json`.

```typescript
import type { IdempotencyStore } from "@idempot/core";
```

The declarations are generated at publish time to ensure types match the published version.

## License

BSD-3-Clause
