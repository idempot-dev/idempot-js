# Testing Guide

## Test Structure

This project uses shared test suites to avoid duplication across similar implementations.

### Store Tests

All store implementations (SQLite, PostgreSQL, MySQL, Redis, Bun SQL) run the shared test suite defined in `packages/core/tests/store-adapter-suite.js` via the `runStoreTests()` function. The suite works with tap and `bun:test`, so the caller passes the `test` function of its runner.

The suite checks the rules in `packages/core/src/store/interface.js`. If you add a rule, add a test for it.

The unit tests of PostgreSQL, MySQL and Redis run the suite against fake clients. `tests/integration/store-suite.test.js` runs it against the real databases.

Individual store test files should:

1. Call `runStoreTests()` with their adapter configuration
2. Add only store-specific edge case tests

Example pattern:

```javascript
// Run shared tests
runStoreTests({
  name: "postgres",
  test,
  createStore: () => {
    const pool = createFakePgPool();
    return new PostgresIdempotencyStore({ pool });
  }
});

// Add store-specific tests only
test("PostgresIdempotencyStore - an idle client error in a store-owned pool is not thrown", async (t) => {
  // PostgreSQL-specific edge case
});
```

### Framework Tests

All framework adapters (Express, Fastify, Hono) run the shared test suite defined in `packages/core/tests/framework-adapter-suite.js` via the `runAdapterTests()` function.

Individual framework test files should:

1. Call `runAdapterTests()` with their adapter configuration
2. Add only framework-specific edge case tests

### Why This Pattern?

- **DRY**: Common interface behavior is tested once, not duplicated N times
- **Consistency**: All implementations are tested against the same interface contract
- **Maintainability**: Changes to interface behavior only need updating in one place
- **Coverage**: 100% coverage is still achieved without redundant tests

## Spec Compliance Suite

`tests/spec/idempotency.feature` is the published Gherkin suite. It runs against a real Express
server and the SQLite store, so it needs no containers.

The canonical copy lives in [`idempot-dev/website`](https://github.com/idempot-dev/website/blob/main/docs/specs/idempotency.feature)
and is published as documentation. The copy here is generated: do not edit it, run
`pnpm run spec:sync` after the upstream file changes. A CI job fails if the two diverge.

Every scenario belongs to exactly one `Rule`, and the `Rule` carries the classification:

- `@draft` plus `@section:x.y` states a requirement of draft-ietf-httpapi-idempotency-key-header-07.
  The section must exist in `SPEC.md`.
- `@library` states behaviour this library chose. The draft does not specify it.

Tags are inherited by the scenarios inside a `Rule`, so a scenario must not carry a class tag of
its own: cucumber would report it as belonging to both classes. That is why the suite is grouped
into Rules of one class each rather than tagging individual scenarios.

```bash
# Run the whole suite
pnpm run test:spec

# Run only the scenarios traced to the draft
pnpm run test:spec:draft

# Fail if a scenario is unclassified, doubly classified, or cites a missing section
pnpm run check:spec-classification
```

The last command also prints the count per class, which is the number the README quotes.

## Running Tests

```bash
# Run unit tests (no external services needed)
pnpm test

# Run integration tests (starts the containers when needed)
pnpm run test:integration

# Run tests with coverage
pnpm run test:coverage

# Verify 100% coverage
pnpm run test:verify-coverage

# Run specific test file
pnpm test packages/stores/postgres/postgres.test.js
```

`pnpm test` excludes `tests/integration/`. The coverage commands include it,
because the Postgres store is only fully covered by those suites, so they need
the container stack described in `CONTRIBUTING.md`, under Running Integration
Tests Locally. `pnpm run test:container:exec <command>` starts the containers and
gives their ports to the command.
