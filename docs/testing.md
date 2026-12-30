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

## Mutation Tests

Coverage shows that a test runs a line. It does not show that a test fails when the line is wrong. `pnpm test:mutation` uses [StrykerJS](https://stryker-mutator.io/docs/stryker-js/introduction/) to make small changes (mutants) to the source of the packages, and runs the unit tests of the package against each one. A mutant survives if all tests pass.

```bash
# Mutate the lines that differ from the merge base with origin/main
pnpm test:mutation

# Mutate all lines of one or more files
pnpm test:mutation packages/core/src/content-negotiation.js
```

The first form includes uncommitted changes and new files. Survivors do not change the exit code, and there is no score to reach. The report for programs is in `reports/mutation/`, and the next run for the same package replaces it. A few changed lines take approximately 5 to 60 seconds for each package, because all unit tests of the package run one time first. A large file of a store takes some minutes.

### What to do with a survivor

Find the group of each survivor:

- **Missing test.** The mutant changes behavior that a caller can observe. Add an assertion of that behavior. Example: `parseAcceptHeader` reads `q` only from the parameter with that name. The mutant that reads each parameter as `q` survived.
- **Redundant code.** A condition or a value has no effect. Propose the removal, and give the reason. Example: `status === 409 && isConcurrent` in `problem-json.js`. The mutant without the comparison survived, because each concurrent conflict has the status 409.
- **No change in behavior.** No test can detect the mutant. Leave it, and give the reason. Example: `Buffer.from(storedBody, "")` for `Buffer.from(storedBody, "utf8")` in `stored-response.js`. Node.js reads an empty encoding as UTF-8.

Do not change the source, and do not add a `Stryker disable` comment, only to remove a mutant. Do not write a test that repeats the implementation.

### Limits

- `packages/stores/bun-sql` is skipped, because only Bun can run its tests.
- The unit tests of PostgreSQL, MySQL and Redis use fake clients. The integration tests do not run, and can detect a survivor in these stores.
- Stryker makes a mutant only if the changed lines contain all of the code that it replaces. A change in the middle of a block, or of an SQL statement or a Lua script of more than one line, does not mutate the whole. Give the path of the file to include these mutants.
- Deleted lines have no mutants. If you only delete lines, the command starts no tests.
- A timeout counts as detected. Some tests use random input. Run the file again before you act on a result that you do not expect.
- If something kills the process, a copy of the repository can stay in `.stryker-tmp/`. You can delete it when no run is active.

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
