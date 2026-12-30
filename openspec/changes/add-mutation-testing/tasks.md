# Tasks

## 1. Dependencies and output

- [ ] 1.1 Add `@stryker-mutator/core` and `@stryker-mutator/tap-runner` at the same exact version.
      If tap then fails with `weird thing got in the queue`, run
      `pnpm install --frozen-lockfile --force`. Verify that `pnpm test:unit` passes and that
      `better-sqlite3` loads.
- [ ] 1.2 Add `reports/` and `.stryker-tmp/` to `.gitignore`. Verify with `git check-ignore`.

## 2. Scope selection

- [ ] 2.1 Write failing `node --test` tests in `scripts/mutation-test.test.js` for the scope, with
      temporary git repositories: committed, uncommitted and untracked changes in one branch, a
      deleted line, a renamed file, changes to tests only, and a missing base. Verify that they fail
      for the correct reason.
- [ ] 2.2 Implement the scope selection in `scripts/mutation-test.js`. Verify that the tests of 2.1
      pass.
- [ ] 2.3 Add the package table, explicit paths, the skip reason of `bun-sql`, and the note for
      Postgres, MySQL and Redis. Add tests for an invalid path, a package without an entry, a skip
      with exit code 0, and the note of a store without mutants. Verify that a test compares the
      table with the directories in `packages/`.

## 3. Mutation run

- [ ] 3.1 Add `scripts/link-mutation-sandbox.js` with a test that uses a temporary workspace. Verify
      that a workspace link resolves into the sandbox and that an external link resolves to the
      installed package.
- [ ] 3.2 Generate the Stryker configuration for each package and run Stryker. Verify that a run for
      one source file of each package in the table passes the initial run and reports more than zero
      mutants. Verify that the run for Hono fails without the link step.
- [ ] 3.3 Return the correct exit code. Verify code 0 with a survivor, code 0 with a change to a
      comment, and a code other than 0 with a unit test that fails.
- [ ] 3.4 Remove the `TAP_` variables from the environment of Stryker. Verify that a run with
      `TAP_GREP=zzz` gives the same report as a run without it.
- [ ] 3.5 Set `ignorePatterns`, `cleanTempDir` and a `tempDirName` for each run, and remove that
      directory after a signal. Create `.worktrees/x/file.js` in the feature worktree and verify
      that the sandbox does not contain it. Verify after a successful run, a failed run, `SIGINT`
      and `SIGTERM` that no test process remains, that the sandbox is absent, that `git status` is
      unchanged, and that `better-sqlite3` loads.
- [ ] 3.6 Add the `test:mutation` and `test:mutation-script` scripts to `package.json`, and to
      `fallow.toml` an `entry` for the link script and an `ignoreDependencies` item for the tap
      runner. Verify that `pnpm verify:fast` passes.

## 4. Guide and rule

- [ ] 4.1 Add a section to `docs/testing.md`: the command, the three groups with one example of each
      from this repository, and the limits from `design.md`. Verify that each command in the section
      runs as written, and that `pnpm docs:build` passes.
- [ ] 4.2 Add the command to the table in `CONTRIBUTING.md`, as optional. Verify that the text does
      not call it a requirement for a pull request.
- [ ] 4.3 Add the rule to `AGENTS.md`: one run before each handoff that changes package source, a
      report of the survivors, no source change or ignore comment only to remove a mutant, and
      `pnpm test:mutation-script` after a change to the scripts. Verify that it links to the guide.

## 5. Integration checks

- [ ] 5.1 On a temporary branch, change one condition in core, one in the Express adapter and one in
      `bun-sql`. Run the command without arguments. Verify that the JSON reports have at least one
      mutant on each of the first two lines and none on other lines, and that `bun-sql` is skipped.
      Record the time.
- [ ] 5.2 Run `packages/core/src/content-negotiation.js` by path. Verify that the report contains
      the survivor in the `q` condition of `parseAcceptHeader`.
- [ ] 5.3 Verify that no hook, no `verify` script and no workflow calls `test:mutation`.
- [ ] 5.4 Run `pnpm test:container:exec pnpm verify` one time on the last commit.

## Workflow follow-up

- Open a separate issue or change for the `Accept` parameter gap, after Morgan approves it.
- Archive the change in this worktree after the pull request requirements are satisfied.
