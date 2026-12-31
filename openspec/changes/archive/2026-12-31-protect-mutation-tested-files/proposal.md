# Proposal

## Why

`pnpm test:mutation` shows survivors, but nothing prevents new ones. A change to core can add code
that no test protects, or delete a test, and no check fails. A rule of no survivors is too strict:
some mutants do not change behavior, and some survivors exist now.

## What Changes

- Add a file with a survivor limit for each protected source file. The limit is the number of
  survivors that the file has now.
- Add `pnpm test:mutation:protected`. It mutates all lines of the protected files. It fails if a
  file has more survivors than its limit, and also if it has fewer, so that the author lowers the
  limit.
- Start with the six files of core that handle a request, its identity and its response. Together
  they have 12 survivors.
- Reject each comment that makes Stryker ignore a mutant in a protected file. A mutant that no test
  can detect is part of the limit.
- Add a CI job that runs the command and the tests of the mutation scripts when a pull request
  changes more than documentation. This job is required for a pull request. It does not run on
  `main`, so it cannot stop a release.
- Change the guide and the agent instructions for protected files.

`pnpm test:mutation` does not change: survivors in a usual run stay information. The git hooks and
`pnpm verify` do not run mutation tests.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `mutation-testing`: protected files have a survivor limit that CI enforces. The requirements that
  say that mutation tests are never a gate get this exception. The capability comes from the change
  `add-mutation-testing` (#531).

## Impact

- `scripts/mutation-test.js`, its tests, and `scripts/mutation-survivor-limits.json`
- `package.json`: one script. No new dependency.
- `.github/workflows/ci.yml`: one job
- `.github/workflows/release.yml`: a condition, so that the skipped job does not skip the release
- `docs/testing.md`, `CONTRIBUTING.md` and `AGENTS.md`
- No runtime code and no published package changes

Prerequisites: #531 and #532 are merged, and `add-mutation-testing` is archived.
