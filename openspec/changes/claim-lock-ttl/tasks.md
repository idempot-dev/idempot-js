# Tasks

Run `pnpm test:container:exec pnpm verify` before each commit. Groups 1 to 3 are the first pull request. Group 5 is a separate pull request. Groups 4 and 6 to 9 are the last one, on a branch that is based on the first.

## 1. Pin the current behavior of core

These tests must pass on the current code. Do not change `packages/core/src` in this group.

- [x] 1.1 In `request-flow.test.js`, make sure that tests pin the exact arguments of `startProcessing` and `complete`, and that a rejected `complete` is logged and does not change the outcome. In `resilience.test.js`, pin that a rejected `complete` counts as a failure of the circuit. Verify that each test fails if its behavior is removed from the source, then restore the source.
- [x] 1.2 If task 1.1 added tests, commit them with the type `test(core)`. Verify with `git show --stat` that the commit contains no source file.

## 2. Add the error for a lost claim

- [x] 2.1 Add `IdempotencyClaimLostError` to `errors.js` and export it from `index.js`. Exclude it in the `errorFilter` of the circuit breaker. Verify with a test that more rejections than `volumeThreshold` leave the circuit closed, and that the caller still gets the error.
- [x] 2.2 Commit with the type `feat(core)`. Verify that `pnpm verify` passes.

## 3. Add lockTtlMs to core

- [x] 3.1 Add the row for `lockTtlMs` to the table in `validation.properties.test.js`, then add the option and its default to `default-options.js` and its check to `validation.js`. Share the check with `ttlMs`, because the limits are the same. Verify that the property tests fail before the change to the source and pass after it.
- [x] 3.2 Change `store/interface.js` as in decision 2 of the design. Declare the result of `startProcessing` as `Promise<unknown>`, so that a TypeScript store that returns `Promise<void>` stays valid. Correct the rule that `lookup` does not return the response of an expired record, and add the rule that a wrapper of a store must pass all arguments and return the claim. Pass the new arguments through `withResilience`, and return the claim. Verify with tests that the wrapped store passes each argument and the claim without a change, and with a type check of a store that returns `Promise<void>`.
- [x] 3.3 In `request-flow.js`, pass the limited lock time to `startProcessing`, and pass the claim and `ttlMs` to `complete`. Verify with tests for the default of 15 minutes, for `lockTtlMs` above `ttlMs`, for a store that returns a claim, and for a store that returns nothing. In the last case, `complete` must get only the key and the response.
- [x] 3.4 Update the rules for `startProcessing` and `complete` in `docs/reference/core.md`. Say that the last arguments are optional, and what a store without them does. Include the two corrected rules from task 3.2, and describe `IdempotencyClaimLostError` there. Verify with `pnpm docs:build`.
- [x] 3.5 Commit with the type `feat(core)`. Verify that `pnpm verify` passes.

## 4. Pin the current behavior of the stores

These tests must pass on the current code, also where the behavior is wrong. Do not change a store in this group.

- [x] 4.1 In `store-adapter-suite.js`, pin the calls without the new arguments: a late `complete` replaces the response of another claim, both while that claim is in progress and after it completed, and `complete` keeps `expiresAt`. Verify that the tests pass for all five stores, and for Bun SQL on all three databases.
- [x] 4.2 Commit with the type `test(core)`, as earlier commits to this suite. Verify with `git show --stat` that the commit contains no store source.

## 5. Keep a renewed record during the PostgreSQL purge

These tasks are in a separate pull request, from the branch `fix/postgres-purge-renewed-record`.

- [x] 5.1 For the PostgreSQL store and for Bun SQL on PostgreSQL, write an integration test with two connections. A transaction claims an expired key again and stays open, a lookup of another key starts its purge, and the transaction then commits. Verify that the record is gone after the lookup with the current code.
- [x] 5.2 Add the expiry condition to the outer `DELETE`, as in decision 9 of the design. Verify that the record now stays. Commit with the type `fix`, one commit for each package.

## 6. Add the shared tests for claims

- [x] 6.1 Write the shared tests for the scenarios in `specs/claim-lifetime/spec.md` that apply to a store: the lock time, the record time after a completion, the three late responses that must be rejected, the late response before another claim, and ten simultaneous claims of a key with an expired lock. Enable them with an option of `runStoreTests`, so that each store commit can turn them on. Verify that they fail for the SQLite store before its change.

## 7. Change the SQL stores

Commit the tests of group 6 with the first store. Make one commit for each store, with the type `feat` and the scope of the package.

- [x] 7.1 SQLite: return the claim, and complete as in decision 4 of the design. Verify that the shared tests for claims pass.
- [x] 7.2 PostgreSQL: do the same. Give the new statement its own name, because `pg` rejects a different text with a known name. Extend the fake pool in `pg-test-helpers.js`. Verify with the shared tests, and with a test in which the dedicated client saves the response and then fails. The fallback must succeed and must not write again.
- [x] 7.3 MySQL: do the same. Extend the fake pool in `mysql-test-helpers.js`. Verify with the shared tests.
- [x] 7.4 Bun SQL: do the same for SQLite, PostgreSQL and MySQL. Read the clock one time in `startProcessing`, because the claim must equal the value in the row. Verify with the shared tests on all three databases.
- [x] 7.5 For PostgreSQL and MySQL, add an integration test in which a reclaim and a late `complete` run at the same time on two connections. Verify over 50 repeats that the record never contains the response of the old claim with the fingerprint of the new claim. Add a test in which two claims complete in the same millisecond. The response of the old claim must not replace the other response.

## 8. Change the Redis store

- [x] 8.1 Add the completion script and the claim, as in decision 5 of the design. Extend the fake client in `redis-test-helpers.js`. Verify with the shared tests against a real server.
- [x] 8.2 Add integration tests for the scenarios in `specs/redis-fingerprint-index/spec.md`, and for the same script sent two times. Verify that they pass against a real server.
- [x] 8.3 Remove the option from task 6.1, because all stores now support claims. Verify that the shared tests run for each store.
- [x] 8.4 Commit with the type `feat(redis-store)`. Verify that `pnpm verify` passes.

## 9. Test the full path and document the option

- [x] 9.1 Add tests to `framework-adapter-suite.js` with the SQLite store and short times: a retry after a crash runs the handler, a retry after the lock time gets the replay, and a late response does not replace the response of the retry. Verify that they pass for all four adapters.
- [x] 9.2 Make sure that the test stores that wrap a store, for example `lost-race-store.js`, pass all arguments and the claim. Verify by a search with `ast-grep` for each `startProcessing` and `complete` method in `tests`, `packages` and `bench`.
- [x] 9.3 Document `lockTtlMs` in `docs/guide/configuration.md` and in the option lists of the framework pages and of `README.md`. Say how to choose the value, and that a handler that runs longer can run twice. Correct each text that says that a retry gets a `409` until the record expires, in `docs`, in the package READMEs and in the JSDoc of the Bun adapter. Verify with `git grep` for `until the record expires` and with `pnpm docs:build`.
- [x] 9.4 In `docs/reference/errors.md`, describe the log entry of a lost claim. Update `startProcessing` and `complete` in the page and the README of each store, and the store section and the request flow in `ARCHITECTURE.md`. Verify with `pnpm docs:build`.
- [x] 9.5 In the configuration guide, add an upgrade note for applications that wrap or subclass a store: `startProcessing` and `complete` must pass all arguments, and `startProcessing` must return the claim. If not, responses are available only for the lock time. Put the same note in the body of each store commit. Verify with `pnpm docs:build`.
- [x] 9.6 Run `pnpm bench:smoke` if a file in `bench` changed. Verify that it passes.
- [x] 9.7 Run each scenario in the three spec files against a real store or the middleware. Verify that each gives the result in the scenario.

## Workflow follow-up

- Keep the second pull request a draft until the change to core is released.
- Archive the change in this worktree after all groups are complete, then run `openspec list`.
