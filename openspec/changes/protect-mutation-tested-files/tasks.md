# Tasks

Prerequisites: #531 and #532 are merged, and the change `add-mutation-testing` is archived. Rebase
this branch on `main` before task 1.1.

## 1. Check of protected files

- [x] 1.1 Add failing tests to `scripts/mutation-test.test.js` with the replacement of Stryker. For
      the limit: the same number, one more, one fewer, a mutant without coverage, a timeout by the
      clock, a timeout by the hit limit, a test process that exits with code 1, a test process that
      a signal stops, a test runner that crashes, an unknown status, and two files of one package
      with different results. For the list: an absent file, a file in a skipped package, a file
      without mutants, an ignored mutant, a limit that is not valid, an empty list without
      `origin/main`, and `--protected` together with a path. Assert the exit code, the name of the
      file, the limit, the new limit for fewer survivors, the line and the replacement of each
      survivor, the number of timeouts and errors, and the line of a timeout by the clock and of an
      ignored mutant. Verify that the tests fail for the correct reason.
- [x] 1.2 Add the `--protected` option with a `timeoutMS` of 20,000, and get the result of each file
      from the report. Verify that the tests of 1.1 pass and that a run without the option still
      exits with code 0 for a survivor.
- [x] 1.3 Add `scripts/mutation-survivor-limits.json` with the six files of `design.md`, and
      `test:mutation:protected` to `package.json`. Measure the limits again on the current `main`.
      Verify that the command exits with code 0 in three runs.

## 2. Guide and rules

- [ ] 2.1 Add protected files to `docs/testing.md`: the command, when to add a file, when to raise
      or lower a limit, a second run before a change to a limit, and the new file when code moves
      out of a protected file. Change the sentences that say that survivors never fail a run. Verify
      that `pnpm docs:build` passes.
- [ ] 2.2 Add the command to `CONTRIBUTING.md` and `AGENTS.md`. Change the statement in `AGENTS.md`
      that no CI job runs `pnpm test:mutation-script`. Verify that `git grep mutation` finds no
      statement that contradicts the spec.
- [ ] 2.3 Change the Purpose in `openspec/specs/mutation-testing/spec.md`, which says "not as a
      gate". Verify with `openspec validate --specs --strict`.

## 3. CI

- [ ] 3.1 Add the `mutation` output and the `mutation` job to `.github/workflows/ci.yml`, with a
      time limit and with `changes` as the only job in its `needs`. Add the job to `needs` and to
      the optional jobs of `ci`. Run the classification script locally for a pull request with code,
      a pull request with documentation only, and a call from `release.yml`. Verify that the output is true only for the first. Run
      the `jq` expression of `ci` locally with four inputs: success, failure, skipped with the
      output true, and skipped with the output false. Verify that only the first and the last pass,
      and that `needs` of `ci` contains `mutation`.

## 4. Integration checks

- [ ] 4.1 Delete the test case `q=0.5;q=1` temporarily. Verify that `pnpm test:mutation:protected`
      names the mutant and fails, and that
      `pnpm test:mutation packages/core/src/content-negotiation.js` exits with code 0.
- [ ] 4.2 Raise one limit by one temporarily. Verify that the command fails and gives the correct
      limit.
- [ ] 4.3 Run `pnpm test:container:exec pnpm verify` one time on the last commit.

## Workflow follow-up

- On the draft pull request, make sure that the `mutation` job runs and that the `CI` job waits for
  it, and record its time in the description.
- After the merge, make sure that the `Release` job on `main` ran and was not skipped.
- Archive the change in this worktree after the pull request requirements are satisfied.
