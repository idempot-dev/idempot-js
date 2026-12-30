# Proposal

## Why

The repository requires 100% coverage, but coverage only shows that a test runs a line. It does not
show that a test fails when the line is wrong. A trial of StrykerJS on `packages/core` left 24 of
1,398 mutants alive in code with 100% coverage. One of them shows a missing test: no test fails when
`parseAcceptHeader` reads each parameter of `Accept` as `q`.

The existing tests are strong (a mutation score of 98.3% for core), so the value is in new changes.
Contributors and coding agents need a fast way to see which of their changed lines no test protects.

## What Changes

- Add `pnpm test:mutation`. By default it mutates the changed lines of the package source. It also
  accepts paths of source files.
- Run the tests of the changed package only, in a sandbox that contains the changed code of all
  workspace packages.
- Report survivors, but do not fail because of them. There is no score threshold.
- Add a guide to `docs/testing.md` for the three groups of survivors: a missing test, redundant
  code, and a mutant that does not change behavior.
- Add a rule to `AGENTS.md`: run the command one time before each handoff of a branch that changes
  package source, and report the survivors.

Out of scope:

- The git hooks, `pnpm verify` and CI do not run mutation tests.
- The survivors that exist today stay as they are. The `Accept` parameter gap is a separate change.
- There is no scheduled run of all packages.

## Capabilities

### New Capabilities

- `mutation-testing`: how a contributor or an agent measures whether tests detect faults in changed
  package source, what the result means, and what the run must not touch.

### Modified Capabilities

None. No library behavior changes.

## Impact

- `package.json` and `pnpm-lock.yaml`: two development dependencies, `@stryker-mutator/core` and
  `@stryker-mutator/tap-runner`. In the trial they added 109 packages to the install.
- `scripts/`: the command, the sandbox link step and their tests
- `.gitignore` and `fallow.toml`: entries for the output, the link script and the tap runner
- `docs/testing.md`, `CONTRIBUTING.md` and `AGENTS.md`
- No runtime code and no published package changes
