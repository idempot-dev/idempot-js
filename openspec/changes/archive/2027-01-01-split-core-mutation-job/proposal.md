# Proposal

## Why

The list of protected files now has all 19 files of core that have mutants. The mutation job for
`core` took 7 minutes 9 seconds on the last pull request, and the job for `frameworks` took 3
minutes 15 seconds. All other jobs ended approximately 3 minutes after the start, so each pull
request waits 4 more minutes for one job.

## What Changes

- Divide the protected files of core into three parts that take approximately the same time:
  `core/1`, `core/2` and `core/3`.
- Let `pnpm test:mutation:protected` accept the name of a part. `core` continues to test all files
  of core, and the command without a name continues to test all protected files.
- Replace the mutation job for `core` in CI with one job for each part. CI then has five mutation
  jobs that run at the same time.
- Put each file that no other part names in the last part, so that a new protected
  file of core always has a job.
- Fail if a part has no job in CI.

Out of scope:

- Parts for `frameworks` and `stores`. Each job takes less than 3 minutes 20 seconds.
- A faster mutation test for one file.
- Changes to the list of protected files or to a limit.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `mutation-testing`: the command for protected files accepts a part of a folder, and CI runs one
  job for each part.

## Impact

- `.github/workflows/ci.yml`: the matrix of the job `mutation` has five entries. The required check
  `CI` does not change.
- `scripts/mutation-parts.js`, `scripts/mutation-scope.js`, `scripts/mutation-test.js` and their tests
- `docs/testing.md`, `AGENTS.md` and `CONTRIBUTING.md`
- Each pull request that changes more than documentation uses two more runners.
- No runtime code, no published package and no dependency changes
