# Tasks

## 1. Command

- [x] 1.1 Add failing tests to `scripts/mutation-test.test.js` for a part: only the files of the
      part, a different number of survivors in a different part, all files of core with the name
      `core`, a file that no part names in the last part, an absent file in a different part, a part
      without a protected file, and an error for `core/4`, `core/0`, `core/` and `stores/1`. Add a
      test that each file that a part names is in one part only and has a limit in
      `scripts/mutation-survivor-limits.json`. Verify that the tests fail for the correct reason.
- [x] 1.2 Add the parts of `design.md` to `scripts/mutation-parts.js`, and accept the name of a part
      after `--protected` in `scripts/mutation-test.js`. Update the usage text, the error text and
      the comment that says that CI has a job for each folder. Verify that
      `pnpm test:mutation-script` passes, and that `pnpm check:audit` reports no complex function.
- [x] 1.3 Add the parts to `docs/testing.md`, `AGENTS.md` and `CONTRIBUTING.md`: the command for one
      part, the time of each part, the part that gets a new file, the edit for a renamed file that a
      part names, and when to move files between the parts. Verify that each command runs as
      written, and that `pnpm docs:build` passes.

## 2. CI

- [x] 2.1 Change the test of the matrix so that it expects one entry for each part of core and for
      each other folder, and verify that it fails. Then change the matrix, the job name, the command
      and the comment about folders in `ci.yml`. Verify that the test passes, and that it fails for
      a matrix without `core/3`.

## 3. Integration checks

- [x] 3.1 Run `pnpm test:mutation:protected` for `core/1`, `core/2` and `core/3`. Verify that each
      run exits with code 0, and that the three runs together have the 19 files of core in
      `scripts/mutation-survivor-limits.json`, each one time.
- [x] 3.2 Run `pnpm test:container:exec pnpm verify` one time on the last commit.

## Workflow follow-up

- On the draft pull request, make sure that `validate-workflows` passes and that five mutation jobs
  run at the same time. Record the time of each job in the description. If a job for core is more
  than 30 seconds slower than `frameworks` in two runs, move files between the parts.
- Archive the change in this worktree after the pull request requirements are satisfied.
