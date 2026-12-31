# Design

## Context

See `proposal.md` for the motivation. `scripts/mutation-test.js --protected` starts Stryker one time
for each package that has a protected file, one after the other. The job `mutation` in `ci.yml` runs
it for all files.

One run of each file on 2026-12-31, with StrykerJS 10.3.0, a timeout of 20 seconds and 4 CPU threads:

| Scope                       | Mutants | Survivors | Time  |
| --------------------------- | ------- | --------- | ----- |
| Bun adapter                 | 22      | 0         | 5 s   |
| Express adapter             | 41      | 3         | 83 s  |
| Fastify adapter             | 96      | 18        | 57 s  |
| Hono adapter                | 17      | 0         | 7 s   |
| SQLite store                | 39      | 1         | 46 s  |
| Redis store                 | 99      | 8         | 150 s |
| MySQL store                 | 103     | 24        | 228 s |
| PostgreSQL store, two files | 263     | 37        | 741 s |
| Core, all files             | 1,395   | 27        | 433 s |

- A second run of the Express, Fastify, Redis and SQLite files, with more threads and a timeout of 5
  seconds, gave the same number of survivors.
- The six protected files of core took 187 seconds on the same machine. The CI job took 4 minutes 2
  seconds and 3 minutes 20 seconds in its two runs on GitHub.
- The job `test` already uses a matrix, and the required job `ci` reads its result as one value.

## Goals / Non-Goals

**Goals:**

- More protected files without a longer wait for a pull request.
- No protected file that CI does not test.

**Non-Goals:**

- A faster job for core. All of its files stay in one job.
- Fewer survivors in the new files.

## Decisions

### A matrix with one entry for each folder

The job `mutation` gets the matrix `folder: [core, frameworks, stores]` with `fail-fast: false`, so
that a failure in one folder does not hide the result of the others. The condition, the dependency on
`changes` and the steps stay. `ci` continues to need `mutation`, so the required check and the
release condition do not change.

Each job also runs `pnpm test:mutation-script`. This takes 5 seconds, and one set of steps is simpler
than a condition or a fourth job.

Alternatives:

- Three separate jobs. Rejected: they repeat the steps, and `ci` must list each one.
- One job for each package. Rejected: it starts seven jobs, and the setup of the Bun and Hono jobs
  takes longer than their tests.
- A run only for the folders that changed. Rejected: the shared suites in `packages/core/tests` test
  the adapters and the stores, so a change to core can let a mutant survive in them.

### The command accepts the name of a folder

`pnpm test:mutation:protected stores` tests the protected files in `packages/stores`. The name of
a folder that has no package, or a second argument, is an error. A folder without a protected file is
not an error: the command says so and exits with code 0, as it does for an empty list.

The command checks the argument first, also if the list is empty. It then checks the full list before
it selects the folder: each limit is valid, and each file is a source file of a known package.
Otherwise, an entry outside `packages/` belongs to no folder, and each job passes without a test of
that file. The other checks need a run of the package, or apply to a package that is skipped. They
apply only to the selected folder, and the job of that folder reports them.

Alternative: accept paths of files. Rejected: the workflow then repeats the list of files.

### A test compares the matrix with the folders

A test in `scripts/mutation-test.test.js` reads the job `mutation` from `ci.yml` and compares its
matrix with the folders in the table of packages. A second test compares this table with each
`package.json` in `packages/`. A package in a new folder without a job thus fails in CI. A folder
without a package has nothing to test, so it needs no job.

The test also fails if the matrix has a different key, because `exclude` can remove a folder, and if
the command does not use the folder of the matrix. It uses regular expressions, because the repository
has no direct dependency that reads YAML.

Alternative: a job that makes the matrix from the folders. Rejected: it adds a job before the
mutation tests for a list that almost never changes.

### The files and their limits

```json
{
  "packages/frameworks/bun/index.js": 0,
  "packages/frameworks/express/index.js": 3,
  "packages/frameworks/fastify/index.js": 18,
  "packages/frameworks/hono/index.js": 0,
  "packages/stores/redis/node-redis.js": 8,
  "packages/stores/sqlite/index.js": 1
}
```

These files read the request, send the replay, or keep the record. On the same machine, the tests for
`frameworks` take 152 seconds, for `stores` 196 seconds, and for the six files of `core` 187 seconds.
The jobs for `stores` and `core` thus take approximately the same time, and each one can be the
slowest. The setup of a job on GitHub adds approximately 30 seconds.

Fastify starts at 18. The limit prevents more survivors now, and each new test lowers it. If the tests
come first, the adapter has no protection until they are complete.

The unit tests of Redis use a fake client, so the integration tests can detect some of its 8
survivors. The limit still shows a new survivor.

Alternative: add MySQL. Rejected: the job for `stores` then takes approximately 7 minutes and is the
slowest one.

### The result for a store with a fake client has the note

The scope selection already gives a note for Redis, MySQL and PostgreSQL. The command for protected
files prints it with the result of the package. No protected file needs it before this change.

## Risks / Trade-offs

- [Three jobs use more runners, so pull requests can wait longer in the queue] → The two new jobs run
  for less than 5 minutes each. If the queue becomes a problem, a new change can put two folders in one
  job. It must change the spec, the command and the test of the matrix.
- [An author runs the command for the wrong folder and CI fails] → The guide says to run all
  folders after a change to core, and to run `frameworks` too after a change to the SQLite store. The
  tests of all adapters use that store. The full run takes approximately 9 minutes.
- [Survivors of Redis that only the integration tests detect raise the limit] → The note and the
  guide state this. The author gives the reason in the pull request.
- [Express has 9 timeouts, and a slow runner can cause more] → The timeout of 20 seconds stays. Each
  file gets its limit only after three runs with the same number.
- [The regular expression does not find the matrix after a change to the format] → The test then
  fails. It does not pass without a comparison.

## Migration Plan

One pull request. To go back, remove the matrix, the test that compares it with the folders, and the
new entries. The job then runs the command without a name. The option can stay.
