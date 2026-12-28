# Tasks

Run `pnpm test:container:exec pnpm verify` before each commit. Groups 1 to 4 are the first pull request. Groups 5 to 8 are the second one, which stays a draft until core is released.

## 1. Pin the current behavior

These tests must pass on the current code, also where the behavior is wrong. Do not change a file in `packages/*/src` or an adapter in this group.

- [x] 1.1 In `framework-adapter-suite.js`, pin the results for a completed `POST` to one path: the same key and body on a second path gets a replay, the same key and a different body gets a `422`, and a new key with the same body gets a `409`. Pin the replay for a different method, a different query string and a different `Host`. Reuse tests that already assert this. Verify that the tests pass for all four adapters.
- [x] 1.2 In `request-flow.test.js`, make sure that tests pin the arguments of `lookup` and `startProcessing`, and the `409` and the warning for a record that cannot be replayed. Verify that each test fails if its behavior is removed from the source, then restore the source.
- [x] 1.3 Commit with the type `test(core)`. Verify with `git show --stat` that the commit contains no source file.

## 2. Add the scope option

- [x] 2.1 Add a row for `scope` to `validation.properties.test.js` and tests for the scenarios in `specs/option-validation/spec.md`. Then add the option to `default-options.js` and its check to `validation.js`. Add the type parameter of decision 3 to `IdempotencyOptions`. Verify that the tests fail before the change and pass after it, and that `pnpm check:types` passes.
- [x] 2.2 Add the problem response `scope-unavailable` to `problem-json.js`. Verify with a test of all its fields. In `begin`, use it for each request with a valid key if the application sets `scope`, because no adapter gives a URL yet. Verify that the store gets no call and that the cause is logged once.

## 3. Add the identity to core

- [x] 3.1 Write `request-identity.js` as in decisions 1 and 2 of the design. Verify with property tests: the output has 64 characters and a comma, equal inputs give equal results, a change of one input changes the key or the fingerprint as the spec says, and an absolute URL gives the same result as its path and query. Pin one literal value of each output, because stored records depend on it.
- [x] 3.2 Pin literal values of `generateFingerprint` for a JSON body, a text body and a binary body, because the fallback depends on them. Verify that they pass without a change to `fingerprint.js`.
- [x] 3.3 In `request-flow.js`, add the optional `url` and `source` to `FlowRequest`, and use the new identity for all store calls if `url` is present. Add the client key and `instance` to the log entry for a response that cannot be saved. Verify that the client key stays in problem responses and logs, also after a lost claim, and that the tests of group 1 pass without `url`.
- [x] 3.4 Call `scope` as in decisions 3 and 4. Verify with tests for each scenario of the requirements "A failed scope refuses the request" and "The scope applies only to requests that use a key", for a valid result of each type, and for `scope` without `url`. Also verify that a refusal does not read the body, that `errorFormatter` applies, that a repeated cause is logged once, and that a failure after a valid result is logged again.

## 4. Use records from earlier versions

- [x] 4.1 Add the second lookup as in decision 5. Verify with tests for each scenario of the requirement "Records from earlier versions apply until they expire", also after a lost claim. Add a test in which the second lookup finds the record only by its fingerprint. The fallback becomes the second call of `lookup`, so correct the stubs that count calls, for example `race-store-helper.js`. Verify that a failed second lookup gives the `503` for the store, and that a request with a new record does only one lookup.
- [x] 4.2 Update the description of the request flow and the identity in `ARCHITECTURE.md`, with the reason for the hash. Do not document `scope` for users yet. Verify with `pnpm format:check`.
- [x] 4.3 Commit groups 2 to 4 with the type `feat(core)`, one commit for each logical change. Verify that no commit has `!`, and that all adapter tests pass without a change to an adapter.

## 5. Prepare the tests for the new identity

- [x] 5.1 Find each test and Cucumber step that seeds or reads a record by its client key. Search with `ast-grep` for `startProcessing`, `lookup` and `generateFingerprint` in `tests`, `packages` and `bench`. The suites that test a store alone do not change. Add one shared helper that makes the stored key and fingerprint of a request, and do not change a seed yet. Verify that the list is in the commit message.
- [x] 5.2 Add a property to the adapter object of `framework-adapter-suite.js` that says if the adapter gives a URL. It selects the seeds, the recorded store arguments and the expected results of group 1. Write the new results as shared tests for the scenarios in `specs/record-identity/spec.md` that a client can see. Verify that the suite passes for all four adapters without the property.
- [x] 5.3 Commit with the type `test(core)`. Verify that the commit contains no source file.

A test that seeds a record with the client key passes through the fallback. It then does not test the new identity, so correct these tests although they do not fail.

## 6. Change the adapters

Make one commit for each adapter, with `feat`, the scope of the package and `!`. Put the upgrade note in the body. In each commit, set the property of task 5.2 in the test file of that adapter, and change the seeds in its integration tests. A commit with `!` must not contain a file in `packages/core`. Verify with `git show --stat`.

- [x] 6.1 Hono: give `c.req.url` and `c`. Verify with the shared tests, with one application at two prefixes through `app.route()`, and with a test through `@hono/node-server` with two `Host` headers. Pin the shared operation of `app.mount()` in a test.
- [x] 6.2 Express: give `req.originalUrl` and `req`. Verify with the shared tests, and with one router at two prefixes in Express 4 and 5.
- [x] 6.3 Fastify: give `request.originalUrl` and `request`, with a fallback for versions without this property. Verify with the shared tests, with one plugin at two prefixes, and with `rewriteUrl` that maps two paths to one. Run the last test also on Fastify 4.0.0.
- [x] 6.4 Bun: give `req.url` and `req`. Verify with the shared tests and the tests in `tests/runtime/bun`.
- [x] 6.5 Set the type of the request in each adapter. Verify with a type test in which `scope` reads a property of the framework request, and in which a wrong property is an error.
- [x] 6.6 Make `url` mandatory in `FlowRequest` and remove the path without it and the property of task 5.2. Commit with the type `refactor(core)`. Verify that `pnpm test:verify-coverage` passes.

## 7. Document the change

- [x] 7.1 In `docs/guide/configuration.md`, add `scope` to the table and a section with one example for each framework. Say that authentication must run first, that the value must be stable and must come from a verified source, how to throw for a missing user, that the message of the error goes to the log and must not contain a token, the outer function for Bun, how to combine a tenant and a user with `JSON.stringify`, and that the host is not part of the identity. Verify each example against a running server, and with `pnpm docs:build`.
- [x] 7.2 In the same guide, add the upgrade note: old records and how to delete them in each store after the last old server stops, the `422` for a changed query, a new key with an old payload, `scope` in the same deployment and a later change of it, other writers in the same table, old and new servers at the same time, an `errorThresholdPercentage` from 34 to 49, rollback, and the content of the `key` column. Verify each deletion command against a real store. Verify with `pnpm docs:build`.
- [x] 7.3 Correct `docs/guide/shared-middleware.md`: the table of results, the advice to add an operation field to the body, and the last section. Verify each row of the new table against a running server.
- [x] 7.4 Make sure that the section `scope-unavailable` in `docs/problems.md` is still correct. Update `docs/reference/errors.md` with the new `503`, its type URI and its log entry, and correct the `409` and `422` sections. In `docs/reference/core.md`, say that the adapters now support `scope`, and that a custom adapter that calls the store directly has no scope. Verify with `pnpm docs:build`.
- [x] 7.5 Update the store and framework pages, with the limit of `app.mount()` on the Hono page, the package READMEs and `examples`. Verify with `git grep -i fingerprint` and `git grep -i "same key"` that no text describes the old behavior.

## 8. Integration checks

- [x] 8.1 Add an integration test for each store that seeds a record in the format of the earlier version and expects a replay. With the released version, save a record in each store and upgrade. Verify the replay on SQLite, PostgreSQL, MySQL, Redis and Bun SQL, and that no table changed. The test is in `store-adapter-suite.js`, which runs on each store. `tests/integration/earlier-records.test.js` keeps the test of an expired record.
- [x] 8.2 Run `pnpm bench:smoke`, and `pnpm bench:quick` before and after the change. Verify that the cost of the second lookup is in the pull request.
- [x] 8.3 Run each scenario in the two spec files against the middleware with a real store. Verify that each gives the result in the scenario.

## Workflow follow-up

- The first pull request refers to #260 and #264. Its release notes say that `scope` refuses each request with a key until the adapters support it. The second one closes both, and says that users are separate only if the application sets `scope`.
- Propose scenarios for the path and the user in `idempot-dev/website`, which owns `tests/spec/idempotency.feature`.
- Tell the author of #235 that the store interface does not change.
- Revise the draft -09 plan, which refers to the closed scope plan.
- Open an issue for the removal of the fallback in a later major release.
- Archive the change in this worktree after all groups are complete, then run `openspec list`.
