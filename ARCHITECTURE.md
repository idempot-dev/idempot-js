# Architecture

## Overview

`idempot-js` is a monorepo containing framework-agnostic idempotency middleware with pluggable storage backends. This project uses **pnpm workspaces** for package management. The architecture follows a **layered plugin pattern** where:

- **Core** defines the idempotency logic and store interface
- **Framework adapters** integrate the middleware into web frameworks
- **Storage backends** persist idempotency records

## Monorepo Structure (pnpm Workspaces)

This project uses **pnpm workspaces** (not npm workspaces). Key implications:

- Use `pnpm install` instead of `npm install`
- Workspace packages are linked via `node_modules/@idempot/*`
- Dependencies between packages use `workspace:*` protocol
- Run `pnpm -r build` to build all packages
- Each package has its own `package.json` with workspace dependencies

When creating a git worktree, always run `pnpm install` in the worktree directory to properly link workspace packages.

```
┌─────────────────────────────────────────────────────────────┐
│             Storage Backend Layer                           │
│  ┌──────────┐  ┌──────┐  ┌─────────┐  ┌──────┐              │
│  │  Redis   │  │SQLite│  │ Postgres│  │ MySQL │              │
│  └──────────┘  └──────┘  └─────────┘  └──────┘              │
└─────────────────────────────────────────────────────────────┘
```

## Directory Structure

```
idempot-js/
├── packages/
│   ├── core/                    # Framework-agnostic idempotency logic
│   │   ├── src/
│   │   │   ├── request-flow.js  # Request flow for all framework adapters
│   │   │   ├── request-identity.js # Key and fingerprint of a stored record
│   │   │   ├── parsed-body.js   # Body text for adapters with a body parser
│   │   │   ├── capture-web-response.js # Capture of a web Response
│   │   │   ├── sql-store.js     # Tables and row conversion for the SQL stores
│   │   │   ├── store-claim.js   # Rules for a claim, for all stores
│   │   │   ├── fingerprint.js   # Request fingerprinting
│   │   │   ├── validation.js    # Key validation & conflict detection
│   │   │   ├── resilience.js    # Circuit breaker & retry logic
│   │   │   ├── interface.js     # Store interface definition
│   │   │   └── default-options.js
│   │   └── tests/
│   │
│   ├── frameworks/              # Framework adapters
│   │   ├── hono/
│   │   ├── express/
│   │   ├── bun/
│   │   └── fastify/
│   │
│   └── stores/                  # Storage backend implementations
│       ├── sqlite/
│       ├── redis/
│       ├── postgres/
│       ├── mysql/
│       └── bun-sql/
│
├── examples/                    # Usage examples
└── tests/                       # Integration tests
```

## Core Package

The core package contains the framework-agnostic idempotency logic. All framework adapters use it.

**Important:** `@idempot/core` is an **internal shared package**, not a user-facing package. Users should never install or import from it directly.

- **Users install:** Framework packages (`@idempot/hono-middleware`, `@idempot/express-middleware`) and store packages (`@idempot/sqlite-store`, `@idempot/redis-store`)
- **Core is:** A transitive dependency that framework and store packages use internally

```
User Application
       │
       ├─► @idempot/hono-middleware ──► @idempot/core (transitive)
       │                                      │
       └─► @idempot/sqlite-store ──────► @idempot/core (transitive)
```

### request-flow.js

Makes all decisions about a request: whether idempotency applies, whether the key is valid, and whether the handler can run. `createRequestFlow(options)` returns the function `begin` and the circuit breaker. For each request, `begin` returns one of these outcomes:

| Outcome   | What the adapter does                                    |
| --------- | -------------------------------------------------------- |
| `pass`    | Calls the handler without idempotency                    |
| `problem` | Sends the problem response                               |
| `replay`  | Sends the stored response                                |
| `run`     | Calls the handler, then gives its response to `complete` |

`begin` gives a promise only if it needs the request body. If not, it gives the outcome itself, so that Express can call the next middleware immediately.

An adapter imports it from `@idempot/core/request-flow`. This path is internal, and its interface can change in each release. For the reason, see [Request Flow in Core](#request-flow-in-core).

The same path exports `createParsedBodyReader`, for a framework that parses the body before the middleware runs. It gives the text of the body, and logs a warning if the client sent a body that no parser read.

It also exports `captureWebResponse`, for a framework that uses the web `Response`. It gives the status, the headers and the body bytes for `complete`, and the body of the response stays readable.

### sql-store.js

Contains what the SQL stores know about their table: its definition for each database, the check of its indexes, the conversion of a row to a record and of a response to a row, the error codes for a duplicate key and for a lock, the retry of a statement after a MySQL deadlock, and the limits and the retry for a locked SQLite file.

A store imports it from `@idempot/core/sql-store`. This path is internal, and its interface can change in each release. For the reason, see [Table Definitions in Core](#table-definitions-in-core).

### store-claim.js

Contains the rules for a claim that do not depend on the database: how long a claim holds its key, the times that `complete` writes and compares, and the errors that it throws if it cannot save the response.

A store imports it from `@idempot/core/store-claim`. This path is internal, and its interface can change in each release. Release a change to the interface in core before a store uses it.

### fingerprint.js

Generates a deterministic fingerprint from the request body. `request-identity.js` adds the route, the user and the query string to it. The result detects when the same idempotency key is used with different payloads.

**Key features:**

- Uses xxHash64, a fast hash that is not cryptographic
- Supports JSONPath expressions for field exclusion
- Handles non-JSON payloads (plain text, etc.)
- Canonicalizes JSON to ensure consistent hashing

### validation.js

Handles request validation and conflict detection. Functions include idempotency key validation, field exclusion validation, conflict detection, and cached response handling.

### resilience.js

Provides resilience against storage backend failures using [opossum](https://nodeshift.dev/opossum/) circuit breaker:

**Features:**

- **Retry logic**: A lookup gets up to 3 attempts in total, with a configurable delay between them. Writes are not retried
- **Timeout**: Operations time out after 500ms (configurable) to prevent hanging. For a lookup, this limit includes all attempts and the delays between them. No new attempt starts after the timeout
- **Circuit breaker**: Opens after 50% failure rate over 10 requests
- **Fail-fast**: While circuit is open, requests fail immediately without calling store
- **Auto-recovery**: Circuit resets after 30 seconds
- **Failure log**: Logs the cause of a failed `lookup` or `startProcessing`. `createRequestFlow` logs a failed `complete`

### interface.js

Defines the `IdempotencyStore` interface that all storage backends must implement. It gives the methods and the rules that each store must obey.

## Framework Adapters

Each framework adapter implements the idempotency middleware pattern for its framework.

### Hono Adapter (`packages/frameworks/hono/`)

**Key characteristics:**

- Uses Hono's middleware pattern
- Accesses request via `c.req` context
- Returns responses via `c.json()` or `c.body()`
- Exposes circuit breaker via `middleware.circuit`

### Express Adapter (`packages/frameworks/express/`)

**Key characteristics:**

- Uses Express middleware pattern (`(req, res, next)`)
- Accesses request via `req` and `res` objects
- Handles async handlers properly
- Supports `preHandler` style for Fastify compatibility

### Bun Adapter (`packages/frameworks/bun/`)

**Key characteristics:**

- Uses Bun's `Request => Response` handler pattern
- Returns a wrapper function that wraps handlers with idempotency enforcement
- Re-creates the request after body consumption so handlers can read the body
- Exposes circuit breaker via `wrap.circuit`

### Fastify Adapter (`packages/frameworks/fastify/`)

**Key characteristics:**

- Uses Fastify's `preHandler` hook
- Handles both sync and async handlers
- Properly clones responses for caching

## Storage Backends

All storage backends implement the `IdempotencyStore` interface. Each has different characteristics:

### SQLite (`packages/stores/sqlite/`)

**Best for:** Single-server, local development, lightweight applications

**Implementation:**

- Uses `better-sqlite3` (synchronous, high-performance)
- Stores records in a single table with indexes on `fingerprint` and `expires_at`
- JSON-serializes response headers for storage

**Persistence considerations:** Use litestream or similar for production deployment.

### Redis (`packages/stores/redis/`)

**Best for:** High-performance, distributed systems, microservices

**Implementation:**

- Uses `ioredis` client
- Stores two keys per request: one by key, one by fingerprint
- Uses Redis TTL for automatic expiration

**Persistence considerations:** Configure AOF (Append Only File) for reliability.

### PostgreSQL (`packages/stores/postgres/`)

**Best for:** Multi-server deployments, existing Postgres infrastructure

**Implementation:**

- Uses `pg` pool for connection management
- TEXT column for response headers
- Indexed queries on key and fingerprint

**Similar schema to SQLite but with:**

- Connection pooling via `pg.Pool`

### MySQL (`packages/stores/mysql/`)

**Best for:** Multi-server deployments, existing MySQL infrastructure

**Implementation:**

- `MysqlIdempotencyStore` uses `mysql2` with connection pooling
- TEXT column for response headers
- Indexed queries on key and fingerprint

**Similar schema to PostgreSQL but with:**

- MySQL-specific syntax (backticks)
- Connection pooling via `mysql2` Pool

### Bun SQL (`packages/stores/bun-sql/`)

**Best for:** Bun runtime applications with SQLite, PostgreSQL, or MySQL

**Implementation:**

- Uses Bun's native SQL API via `bun:sql`
- Supports SQLite, PostgreSQL, and MySQL via connection string
- Auto-detects adapter from URL format
- Maximum performance for Bun environment
- `index.js` selects the database and applies the claim rules. `sqlite.js`, `mysql.js` and `postgres.js` contain the statements of each database

## Request Flow

### Normal Request (First Request with Key)

1. Request arrives at framework adapter
2. Framework adapter: Call `begin` of the request flow
3. Core: Extract idempotency key from header
4. Core: Validate key length (21-255 chars)
5. Core: Make the stored key and the fingerprint from the method, the path, the user, the client key, the query string and the body
6. Core: Call store.lookup(key, fingerprint), then look for a record of an earlier version. See [Identity of a Record](#identity-of-a-record)
7. Store: Query database by key and fingerprint
8. Core: Check for conflicts (none found)
9. Core: Call store.startProcessing(key, fingerprint, ttlMs, { lockTtlMs })
10. Store: Insert record with status='processing', which holds the key for `lockTtlMs`, and return the claim
11. Framework adapter: Call the handler
12. Handler: Execute business logic
13. Framework adapter: Capture the status, the headers and the body bytes
14. Core: Remove cookies, and encode the body as text or base64
15. Core: Call store.complete(key, response, { claim, ttlMs })
16. Store: If the claim is still current, update record with status='complete' and response data, which expire after `ttlMs`
17. Framework adapter: Return response to client. Express and Fastify do not wait for steps 14 to 16

### Duplicate Request (Same Key, Same Payload)

1-7. Same as above 8. Core detects byKey exists with same fingerprint 9. Core extracts cached response 10. Core adds x-idempotent-replayed: true header 11. Framework adapter returns cached response without calling handler

### Conflict Scenario (Same Key, Different Payload)

1-7. Same as above 8. Core detects byKey exists with different fingerprint 9. Core returns 422 Unprocessable Entity with error message 10. Framework adapter returns error response

### Concurrent Request (Same Key, Simultaneous Requests)

1. Request A arrives, starts processing
2. Request B arrives with same key
3. Core detects byKey with status='processing'
4. Core returns 409 Conflict (request already in progress)
5. Client should retry after delay

### Late Response (the Lock of the First Request Ended)

1. Request A claims the key, and its handler runs for longer than `lockTtlMs`
2. Request B arrives with the same key and claims it. Its handler runs
3. Request A completes. The store compares the claim of A with the `expires_at` of the record
4. The store rejects the response of A with `IdempotencyClaimLostError`, and core logs it
5. Client A gets the response of A. Later retries get the response of B

## Key Design Decisions

### IETF Draft Compliance

The library follows [draft-ietf-httpapi-idempotency-key-header-07](https://datatracker.ietf.org/doc/html/draft-ietf-httpapi-idempotency-key-header-07):

- Uses `Idempotency-Key` header (case-insensitive)
- Returns `409 Conflict` for concurrent processing
- Returns `422 Unprocessable Entity` for key reuse with different payload
- Adds `x-idempotent-replayed: true` header on cached responses

### Key Length Requirements

Default 21-255 character range (nanoid default) provides ~126 bits of entropy, preventing:

- Key exhaustion attacks (short keys)
- Collision attacks (insufficient entropy)

The minimum of 21 is enforced at middleware initialization - values below 21 will throw an error.

### Resilience Pattern

The circuit breaker pattern provides graceful degradation:

1. **Fail-fast on storage failures** - Prevents cascading failures
2. **Retry with backoff** - Transient failures are handled automatically
3. **Automatic recovery** - System recovers when storage becomes available
4. **Monitoring** - Exposes circuit state for observability

### Runtime Support Strategy

- **Node.js**: Full support via better-sqlite3, ioredis, pg, mysql2
- **Bun**: Native SQLite via `bun:sqlite`, ioredis support
- **AWS Lambda**: Planned (DynamoDB or Redis via AWS SDK)
- **Cloudflare Workers**: Planned (KV storage)

### Store Interface Design

The `IdempotencyStore` interface is intentionally simple:

- **Key-based lookups** enable O(1) performance
- **Fingerprint-based lookups** detect key collisions
- **Atomic operations** prevent race conditions
- **TTL-based expiration** avoids manual cleanup

### Request Flow in Core

The request flow is in one module in core. An adapter does only the work that depends on its framework: it reads the request, sends a response and captures the response of the handler.

**Reason:** each adapter had its own copy of the flow, so each change to the flow needed the same edit in four files. Ten commits had to do this. With the flow in core, such a change is one edit.

**Rule for adapters:** an adapter must not contain the header names `idempotency-key` and `accept`, a status code of the flow, or a call to the store.

Core returns an outcome and does not call the handler, because Express and Fastify cannot wait for the handler. An adapter that can wait, such as Hono or Bun, must await `complete` before it sends the response. If it does not, a client that retries immediately can get a `409` and not the replay.

The path `@idempot/core/request-flow` is internal, because open issues will change its interface. Each published adapter depends on one exact version of core, so an adapter always gets the interface that it was released with. Release a change to the interface in core before an adapter uses it.

This decision replaces KTD5 from pull request #186, which kept a copy of the flow in each adapter.

### Identity of a Record

`request-identity.js` makes the key and the fingerprint that a store gets. The key contains the method, the path, the owner and the key of the client. The fingerprint contains the method, the path, the owner, the query string and the fingerprint of the body.

**Reason:** two operations can have the same key and body. If the store cannot tell them apart, the second operation gets the response of the first, or a false conflict.

Both values are hashes:

- The function is SHA-256 and not xxHash64, because a client controls the path and the key. A client that finds a collision gets the response of another client.
- The values have 64 characters, because users made MySQL tables with `VARCHAR(64)` for the fingerprint, and the store does not change a table that exists.
- The prefix `v2,` contains a comma, which a key of a client cannot contain. A client thus cannot name a stored record.

**Rule:** if you change the values, each stored record becomes unreachable, and a retry runs the handler again. Use a new prefix, and read the earlier records until they expire.

If a request has no record with the new key, the flow does a second lookup with the key of the client and the fingerprint of the body. It finds a record that an earlier version saved. That record applies by the earlier rules, but only if it has the same key. A request with a new record does one lookup.

### Table Definitions in Core

The definition of the table and the conversion of its rows are in one module in core. A store contains its connections, its driver calls and the statements of its operations.

**Reason:** each store had its own copy, and the copies became different. The fix for a `JSON` column of headers needed the same edit in three stores. A new PostgreSQL table had a constraint on `status` in one store and not in the other.

**Rules:**

- The module must not import a database driver, because the Bun SQL store runs only in Bun and the other stores run in Node.js.
- The statements of `lookup`, `startProcessing` and `complete` stay in the stores. The stores use different numbers of round trips and prepared statements.

The path `@idempot/core/sql-store` is internal. Each published store depends on one exact version of core, so release a change to the interface in core before a store uses it.

### Middleware Composition

Framework adapters follow middleware patterns where idempotency wraps the handler and can be combined with other middleware like authentication.

The middleware:

1. Checks request method (only POST/PATCH protected)
2. Validates idempotency key (if present)
3. Generates fingerprint
4. Checks storage for conflicts or cached response
5. Either returns cached response or calls handler

## Testing Strategy

### Reusable Framework Adapter Test Suite

All framework adapters (Hono, Express, Fastify) share a common test suite defined in `packages/core/tests/framework-adapter-suite.js`. This ensures consistent behavior across all adapters while reducing test code duplication by ~85%.

**Usage:**

```javascript
import { runAdapterTests } from "@idempot/core/tests/framework-adapter-suite.js";

runAdapterTests({
  name: "framework-name",
  setup: async () => ({
    mount: (method, path, middleware, handler) => {
      /* framework-specific */
    },
    request: async (options) => {
      /* return { status, headers, body } */
    },
    teardown: async () => {
      /* cleanup */
    }
  }),
  createMiddleware: (options) => idempotency(options),
  createStore: () => new SqliteIdempotencyStore({ path: ":memory:" })
});
```

**Test Coverage (20 shared tests):**

- HTTP method handling (GET pass-through)
- Key validation (length, empty, commas, required/optional)
- Caching behavior (first request, replay, call count)
- Conflict detection (concurrent, payload mismatch, fingerprint collision)
- Error handling (lookup failure, startProcessing failure, complete failure)
- Configuration (field exclusion, PATCH method, body types)

**Benefits:**

- Consistent behavior across all adapters
- ~85% reduction in test code (1,822 lines → ~280 lines)
- Easy to add new framework adapters (only ~30 lines needed)
- Single source of truth for idempotency behavior

### Unit Tests

- Core functions tested in isolation
- Storage backends tested with mocks
- Edge cases (empty body, non-JSON, timeouts)

### Integration Tests

- Each framework adapter tested with real handlers
- Each storage backend tested with real database
- End-to-end request/response cycles

### Runtime Tests

- Bun-specific tests run with Bun runtime
- AWS Lambda and Cloudflare Workers tests planned

### Local Development

For local development, integration tests run against Redis, Postgres and MySQL containers managed by [apple/container](https://github.com/apple/container), or by Docker if apple/container is not installed.

**Container Configuration with apple/container:**

- Container name: `idempot-js-dev`
- Redis: `arm64v8/redis:7-alpine` on port 6379
- Postgres: `postgres:16-alpine` on host port 5433 (container port 5432)
- MySQL: `arm64v8/mysql:8` on host port 3307 (container port 3306)
- Database: `test` with user `idempot` / password `idempot`

Postgres is published on 5433 and MySQL on 3307 to stay clear of local services
on the default ports 5432 and 3306. The integration suites read `POSTGRES_PORT`
(default 5433) and `MYSQL_PORT` (default 3307); CI sets both to the default ports
to match its service containers.

With Docker, the containers use the `redis:7-alpine`, `postgres:16-alpine` and
`mysql:8` images. Each worktree has its own containers, with free host ports and
with the data in memory. `test:container:exec` gives the ports to a command.

**npm Scripts:**

| Script                   | Description                                 |
| ------------------------ | ------------------------------------------- |
| `test:container:start`   | Start Redis, Postgres and MySQL containers  |
| `test:container:stop`    | Stop and remove containers                  |
| `test:container:restart` | Restart containers                          |
| `test:container:exec`    | Start containers if needed, run a command   |
| `test:integration`       | Start containers if needed, run integration |

**Usage:**

```bash
# Start containers if needed, run the integration suites
pnpm run test:integration

# Start containers for manual testing
pnpm run test:container:start

# Stop and remove the containers
pnpm run test:container:stop
```

With apple/container, the containers use arm64 architecture (native to Apple Silicon) to avoid Rosetta translation overhead.

## Extensibility

### Adding a New Storage Backend

1. Read the rules for a store in `packages/core/src/store/interface.js`
2. Implement all methods: `lookup`, `startProcessing`, `complete`, `close`
3. Follow existing patterns (see `packages/stores/sqlite/` for a reference implementation). Use `@idempot/core/store-claim`, and for an SQL database also `@idempot/core/sql-store`
4. Run the shared tests with `runStoreTests()`, also against the real database (see `docs/testing.md`)
5. Add to `examples/` directory
6. Update README with backend matrix

**Note:** Import the `IdempotencyStore` type from `@idempot/core` in JSDoc, and add `@implements {IdempotencyStore}` to the class. Do not copy the type.

### Adding a New Framework Adapter

1. Call `createRequestFlow(options)` from `@idempot/core/request-flow` when the middleware is created
2. For each request, call `begin` with the method, the URL, the request of the framework, a function that gets a header and a function that reads the body
   - Give the URL that the server received: before a rewrite, and with the prefix of a router
   - If the framework parses the body before the middleware runs, read it with `createParsedBodyReader`
3. If `begin` gives a promise, wait for it. In a framework such as Express, do not use `await` for an outcome that is not a promise, because a later body parser can then lose the body
4. Do what the outcome tells the adapter, and obey the rule in [Request Flow in Core](#request-flow-in-core)
5. Capture the status, the headers and the body bytes of the handler's response for `complete`
   - For a web `Response`, use `captureWebResponse`. For a Node `ServerResponse`, use `captureNodeResponse`
6. Expose `circuit` for monitoring
7. Run the shared tests with `runAdapterTests()`, and write integration tests

### Custom Fingerprinting

Override `excludeFields` to customize what's included in fingerprint. Supports JSONPath expressions for root-level fields, nested fields, and deep nesting.
