# Proposal

## Why

The survivor limits protect six files of core, and no adapter and no store. One CI job tests them,
and it is already the slowest job. Each new file in that job makes every pull request slower.

## What Changes

- Split the CI job for mutation tests into three jobs that run at the same time: `core`,
  `frameworks` and `stores`, one for each folder in `packages/`.
- Let `pnpm test:mutation:protected` accept the name of a folder, so that each job tests only its own
  files. Without a name, the command tests all protected files, as it does now.
- Fail if a protected file or a folder in `packages/` has no job.
- Protect six more files: the four adapters, the SQLite store and the Redis store. The limit of each
  file is the number of survivors that it has now.
- State in the result for the Redis store that the integration tests did not run. The command for
  protected files does not do this now, although the spec requires it.

Out of scope:

- PostgreSQL and MySQL. Their runs take 12 and 4 minutes.
- Bun SQL, because only Bun can run its tests.
- More files of core.
- Tests that remove the survivors of the new files. Fastify has 18, and 11 of them are in the code
  that copies a multipart body. That is a separate change.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `mutation-testing`: the command for protected files accepts a folder, and CI runs one job for each
  folder.

## Impact

- `.github/workflows/ci.yml`: the job `mutation` gets a matrix. The required check `CI` does not
  change.
- `scripts/mutation-test.js`, its tests, and `scripts/mutation-survivor-limits.json`
- `docs/testing.md`, `AGENTS.md` and `CONTRIBUTING.md`
- No runtime code, no published package and no dependency changes
