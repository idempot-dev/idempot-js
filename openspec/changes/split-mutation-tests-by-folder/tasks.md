# Tasks

## 1. Command

- [x] 1.1 Add failing tests to `scripts/mutation-test.test.js` for a folder: only the files of the
      folder, a different number of survivors in a different folder, a limit that is not valid and an
      absent file in a different folder, a skipped package in the selected folder and in a different
      one, all files without a name, a folder without a protected file, an unknown name with and
      without an empty list, two names, an entry outside `packages/` together with a folder, and the
      note for a protected Redis file. Change the test that rejects a path together with
      `--protected`, because one argument is now valid. Verify that the tests fail for the correct
      reason.
- [x] 1.2 Accept the name of a folder after `--protected`. Check the full list before the selection,
      and print the note of a package. Verify that the tests of 1.1 pass, and that
      `pnpm check:audit` reports no complex function.
- [x] 1.3 Add the folder to the command in `docs/testing.md`, `AGENTS.md` and `CONTRIBUTING.md`: run
      the folder that changed, run `frameworks` too after a change to the SQLite store, and run all
      folders after a change to core. Verify that each command runs as written.

## 2. Protected files

- [x] 2.1 Add the six files of `design.md` to `scripts/mutation-survivor-limits.json`. Verify that
      `pnpm test:mutation:protected frameworks` and `pnpm test:mutation:protected stores` exit with
      code 0 in three runs each, with 4 CPU threads.
- [x] 2.2 Update the text about protected files in `docs/testing.md`: the files that are protected,
      the time of each folder and of the full run, the reasons that PostgreSQL, MySQL and Bun SQL are
      not protected, and the meaning of a survivor in a store with a fake client. Verify that
      `pnpm docs:build` passes.

## 3. CI

- [x] 3.1 Add a failing test that compares the matrix of the job `mutation` with the folders of
      the packages. Then add the matrix with `fail-fast: false`, the name of the folder in the job
      name, and the folder in the command. Verify that the test passes, that it fails for a matrix
      without `stores`, and that `zizmor` reports nothing. Run the `jq` expression of `ci` locally
      for a mutation job that succeeded, failed, and was skipped with the output true and false.
      Verify that only the first and the last pass.

## 4. Integration checks

- [x] 4.1 Remove one assertion from the tests of the Express adapter temporarily, so that a mutant
      survives. Verify that the command fails for `frameworks`, names the mutant, and exits with code
      0 for `stores`.
- [x] 4.2 Run `pnpm test:container:exec pnpm verify` one time on the last commit.

## Workflow follow-up

- On the draft pull request, make sure that three mutation jobs run at the same time, and record
  the time of each job in the description.
- After the merge, make sure that the next scheduled or manual run of the release workflow does not skip
  the `Release` job. A push to `main` skips it by design.
- Propose a separate change for the survivors of the Fastify adapter.
- Archive the change in this worktree after the pull request requirements are satisfied.
