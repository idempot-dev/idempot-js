# Tasks

Run `pnpm test:container:exec pnpm verify` before each commit.

## 1. Pin the current behavior

These tests must pass on the current code, also where the behavior is wrong. Do not change `packages/core/src` in this group.

- [ ] 1.1 In `packages/core/tests/validation.properties.test.js`, write the table of options and the generator of valid configurations, as in decisions 3 and 4 of the design. Include each top-level option and each `resilience` option. Verify with property 1, which must accept 1000 configurations.
- [ ] 1.2 Add properties 2 to 5. For each integer option, include the faults `null`, not a number, not an integer, not a safe integer, and outside each limit. Include a `store` with one missing method, and `excludeFields` with one invalid entry among valid entries. Leave `null` and `undefined` out of the faults for a wrong type or a wrong entry. Verify with `pnpm exec tap --disable-coverage packages/core/tests/validation.properties.test.js`.
- [ ] 1.3 Pin the two gaps: `maxKeyLength` below 21 without a `minKeyLength` is accepted, and an unknown `resilience` key is accepted. Also pin that `minKeyLength` 21 with `maxKeyLength` 20 causes the error for the pair. Then delete the old properties. Keep the examples for `undefined`, no argument, `null` and an empty object. Verify that each deleted test has a row or a property that covers it.
- [ ] 1.4 Run the file with 100 different seeds. Verify that no run fails.
- [ ] 1.5 Change each limit in `validation.js` by one, remove one `null` check, and change one message, one at a time. Verify that a property test fails for each change, then restore the file.
- [ ] 1.6 Commit with the type `test(core)`.

## 2. Reject unknown resilience options

- [ ] 2.1 Change the test from task 1.3 to expect `Unknown option: resilience.<key>`, also for the value `undefined`. Verify that it fails.
- [ ] 2.2 Add the shared check for unknown names, as in decision 1 of the design. Verify that the test passes and that all other tests pass without edits.
- [ ] 2.3 Say in `docs/guide/configuration.md` that an unknown `resilience` option causes an error. Verify with `pnpm docs:build`.
- [ ] 2.4 Commit with the subject `fix(core): reject unknown resilience options`. In the body, say that an application with an unknown `resilience` key now fails at startup, and that the user must correct or remove the key.

## 3. Reject a maxKeyLength below 21

- [ ] 3.1 In the table, set the lower limit of `maxKeyLength` to 21 and add the fault with the message `maxKeyLength must be at least 21`. Change the example with `minKeyLength` 21 and `maxKeyLength` 20 from task 1.3 to expect the same message. Verify that the test fails.
- [ ] 3.2 Apply one lower bound to both key lengths, as in decision 2 of the design. Verify that the test passes and that all other tests pass without edits.
- [ ] 3.3 Give the range 21 to 255 for both key lengths in `docs/guide/configuration.md`. Verify with `pnpm docs:build`.
- [ ] 3.4 Commit with the type `fix(core)`.

## 4. Check the complete change

- [ ] 4.1 Run the property tests with 100 different seeds again. Verify that no run fails.
- [ ] 4.2 Do task 1.5 again. Also remove the check for unknown `resilience` names, and change the lower bound of `maxKeyLength` by one. Verify that a property test fails for each change, then restore the file.
- [ ] 4.3 Run the scenarios in `specs/option-validation/spec.md` against the validator. Verify that each gives the result in the scenario.

## Workflow follow-up

- Archive the change in this worktree, then run `openspec list`.
