# Tasks

Run `pnpm test:container:exec pnpm verify` before each commit.

## 1. Pin the current behavior

These tests must pass on the current code, also where the behavior is wrong. Do not change `packages/core/src` in this group.

- [ ] 1.1 Create `packages/core/tests/fingerprint.properties.test.js` with properties 1 to 4 from decision 5 of the design. Verify with `pnpm exec tap --disable-coverage packages/core/tests/fingerprint.properties.test.js`.
- [ ] 1.2 Pin the wrong results for exclusions. With `$.items[*]`, a slice and a filter, the first item changes the fingerprint. These cause an error: `length` for an array at the root, for a nested array and for a string, a filter on a `null` item, and a slice after an entry that excludes the same item. The order of `$.items[*].k` and `$.items[?(@.k==1)]` has an effect if the second item of the array matches. Verify that the tests pass.
- [ ] 1.3 Add examples for number precision, a byte order mark, and whitespace in a body that is not JSON. Also add examples for two filters that match different items, for a field of an object with the name `length`, and for the number of excluded items. In `parsed-body.test.js`, make sure that an example covers `null` and `0`. Verify that the tests pass.
- [ ] 1.4 Pin in `packages/core/tests/request-flow.test.js` that `begin` rejects with a `RangeError` for a body with too many nested levels, that it accepts 1000 levels, and that it rejects with the same error if `readBody` throws a different `RangeError`. Verify that the tests pass.
- [ ] 1.5 Delete each example in `fingerprint.test.js` that a property replaces. Verify that each deleted test has a property that covers it.
- [ ] 1.6 Run the property tests with 100 different seeds. Verify that no run fails.
- [ ] 1.7 In `fingerprint.js`, remove the sort of the keys, remove the exclusion at the root, and remove the exclusion by JSONPath, one at a time. Verify that a property fails for each change, then restore the file.
- [ ] 1.8 Commit with the type `test(core)`.

## 2. Correct the exclusions

- [ ] 2.1 Change the tests from task 1.2 to expect the results in the spec, and add properties 5 to 7. Verify that they fail.
- [ ] 2.2 Find all matches first and then delete, as in decision 1 of the design. Verify that the tests pass and that all other tests pass without edits.
- [ ] 2.3 In `docs/guide/configuration.md`, describe the entries that match array items, the number of items, a filter that fails on an item, and the limits of number precision. Also say what occurs at the upgrade. Verify with `pnpm docs:build`.
- [ ] 2.4 Commit with the subject `fix(core): exclude the first item that a JSONPath matches`. In the body, say that a retry of a request from before the upgrade can get a `422`, and for which configurations.

## 3. Refuse a body with too many nested levels

- [ ] 3.1 Change the test for nested levels from task 1.4 to expect the problem response from decision 4 of the design, and no call to the store. Add the scenario for a corrected request. Verify that the tests fail.
- [ ] 3.2 Add the case to the shared suite of the adapters, so that it runs for Express, Fastify, Hono and Bun. Give the body as text with 20,000 nested arrays and a JSON content type. The test client of Hono serializes each body, so first change it to send text as it is. Verify that the case fails for each adapter because of the stack overflow, and not because of a `200`. The suite runs only on Node, so also add a test in `tests/runtime/bun/` with 200,000 nested arrays. Verify with `pnpm test:bun` that it fails.
- [ ] 3.3 Add the problem response and catch the stack overflow in `claimKey`, as in decisions 3 and 4 of the design. Correct the JSDoc of `createRequestFlow`, which says that `begin` rejects with each error of `readBody`. Verify that the tests pass on Node and on Bun, and that all other tests pass without edits.
- [ ] 3.4 Describe the error in `docs/reference/errors.md`. Verify with `pnpm docs:build`.
- [ ] 3.5 Commit with the subject `fix(core): refuse a body with too many nested levels`.

## 4. Check the complete change

- [ ] 4.1 Run the property tests with 100 different seeds again. Verify that no run fails.
- [ ] 4.2 Do task 1.7 again. Also delete in the callback again, remove `ignoreEvalErrors`, and remove the check of the error message in `claimKey`. Verify that a test fails for each change, then restore the files.
- [ ] 4.3 Run each scenario in `specs/request-fingerprint/spec.md`. Verify that each gives the result in the scenario.
- [ ] 4.4 Run `pnpm bench:smoke`. Verify that it passes.

## Workflow follow-up

- Archive the change in this worktree, then run `openspec list`.
