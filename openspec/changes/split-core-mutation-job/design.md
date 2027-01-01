# Design

## Context

See `proposal.md` for the motivation. The job `mutation` in `ci.yml` has the matrix
`folder: [core, frameworks, stores]`. Each job runs `pnpm test:mutation:protected <folder>`, which
starts Stryker one time for each package in the folder. A test in `scripts/mutation-test.test.js`
compares the matrix with the folders in the table of packages.

The change that added the folders kept all files of core in one job. Core then had six protected
files and 503 mutants. It now has 19 files and 1,375 mutants.

Times of the last pull request, in [run
53119330889](https://github.com/idempot-dev/idempot-js/actions/runs/53119330889):

| Job          | Mutation tests | Full job |
| ------------ | -------------- | -------- |
| `core`       | 391 s          | 429 s    |
| `frameworks` | 159 s          | 195 s    |
| `stores`     | 131 s          | 159 s    |

One run of each file of core on 2027-01-01, on a computer with 12 processor threads, with 4 test
runners and a timeout of 20 seconds. Each time includes approximately 11 seconds for the start and
the first test run:

| File                       | Mutants | Time    |
| -------------------------- | ------- | ------- |
| `validation.js`            | 346     | 104.3 s |
| `request-flow.js`          | 179     | 55.1 s  |
| `fingerprint.js`           | 71      | 43.5 s  |
| `request-identity.js`      | 61      | 42.1 s  |
| `content-negotiation.js`   | 85      | 39.9 s  |
| `resilience.js`            | 84      | 22.5 s  |
| `sql-store.js`             | 137     | 21.7 s  |
| `default-options.js`       | 4       | 19.8 s  |
| `stored-response.js`       | 55      | 19.8 s  |
| `problem-json.js`          | 52      | 19.7 s  |
| `capture-node-response.js` | 90      | 18.1 s  |
| `to-loggable.js`           | 55      | 17.3 s  |
| `store-setup.js`           | 58      | 16.7 s  |
| `parsed-body.js`           | 50      | 14.7 s  |
| `failure-log.js`           | 16      | 14.0 s  |
| `markdown-formatter.js`    | 19      | 14.0 s  |
| `apply-defaults.js`        | 7       | 11.9 s  |
| `errors.js`                | 4       | 11.6 s  |
| `capture-web-response.js`  | 2       | 11.5 s  |

The number of mutants does not predict the time: `sql-store.js` has two times the mutants of
`request-identity.js` and takes half the time.

## Goals / Non-Goals

**Goals:**

- No mutation job for core takes more than 30 seconds longer than the job for `frameworks`. That job
  took 167 to 202 seconds in its last 11 successful runs, so a smaller difference shows nothing.
- Each protected file of core is tested in exactly one job, also if an author forgets to assign it.

**Non-Goals:**

- Parts that balance themselves.
- Parts for the other folders.

## Decisions

### Three parts

One run of each split on the same computer:

| Split   | Time of each part  | Slowest job in CI, estimate |
| ------- | ------------------ | --------------------------- |
| 1 part  | 315 s              | 429 s, measured             |
| 2 parts | 168 s, 154 s       | 250 s                       |
| 3 parts | 115 s, 117 s, 94 s | 185 s                       |

Three more runs of the third part took 92, 93 and 95 seconds. It is the fastest part, and it also
gets each new file.

The estimate multiplies the time by 391 / 315 and adds 38 seconds for the other steps of the job.
With three parts, `frameworks` is the slowest mutation job, so a fourth part does not make the
workflow faster. The parts of each split together gave the same 1,375 mutants, 4 survivors and 22
timeouts as the run of all files.

### The last part has all files that no other part names

`scripts/mutation-parts.js` names the files of the first two parts of core:

1. `validation.js`, `content-negotiation.js`, `store-setup.js`, `failure-log.js`
2. `request-flow.js`, `sql-store.js`, `problem-json.js`, `to-loggable.js`, `parsed-body.js`,
   `errors.js`, `capture-web-response.js`
3. All other files of core

The times above are from before commit 5140b21, which removed 101 mutants from `validation.js`. The
first part then took 70 seconds and the second part 118 seconds, so `content-negotiation.js` moved to
the first part. With the list above, the parts take 103, 88 and 99 seconds on the same computer. The
estimate for the slowest job in CI is then 166 seconds.

A new protected file goes to the third part without an edit of the parts. If an author renames or
deletes a file that a part names, the author must also edit that part. No file can be without a
part, so the command needs no check for this. A test makes sure that no file is in two parts and
that each named file has a limit. Without this test, the name of a deleted file stays in the list.

Alternatives:

- Name the files of all three parts. Rejected: a new file then needs an edit in two lists, and a
  missing edit must be an error.
- Divide the files by size in the script. Rejected: with the measured times, this gives 132, 153 and
  50 seconds. The slowest job in CI then takes approximately 228 seconds, longer than `frameworks`.
- Put the part next to each limit in `mutation-survivor-limits.json`. Rejected: the format of the
  list changes for all files, and only core has parts.
- Give the files in the matrix of `ci.yml`. Rejected: the workflow then repeats the list of files.

### The name of a part is the folder and a number

`pnpm test:mutation:protected core/1` tests the first part. The author can copy the name from the
failed job `Mutation Tests (core/1)`. The parts have no subject, so a word as a name says something
that is not true.

`core` stays valid and tests all parts in one run of Stryker. `frameworks/1` is an error, because
that folder has no parts. The command checks the name first and then the full list, as it does now.

### The matrix has one entry for each job

`mutation-scope.js` exports the names that the command accepts: each folder and each part. A folder
that has parts needs no job of its own. The matrix becomes
`target: [core/1, core/2, core/3, frameworks, stores]`, because `folder` is no longer correct for
each entry. The test that compares the matrix with the folders compares it with the other names.

Alternative: a second key `part` in the matrix. Rejected: it needs `include` or `exclude` for the
folders without parts, and the test forbids these keys because they can remove a folder.

## Risks / Trade-offs

- [A file grows, and one part becomes slow] → The guide says to move files between the parts if a
  job for core is more than 30 seconds slower than the job for `frameworks` in two runs. No check
  does this.
- [Two more jobs for each pull request, so others can wait longer in the queue] → The jobs for core
  then take approximately 9 minutes of runner time in total, and not 7.
- [The estimate for CI is wrong, because a runner of GitHub is different from the computer] → The
  pull request shows the time of each job. If a job for core is more than 30 seconds slower than
  `frameworks` in two runs, move files before the merge.
- [A job for one part writes `reports/mutation/core.json` with only its files] → Each job has its
  own checkout. On the computer of an author, the next run already replaces the report.

## Migration Plan

One pull request. To go back, restore the matrix with `core` and remove the parts.
