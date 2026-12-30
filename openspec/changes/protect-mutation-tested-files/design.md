# Design

## Context

See `proposal.md` for the motivation. `scripts/mutation-test.js` starts Stryker one time for each
package and reads the JSON report. With explicit paths, it tests full files.

A trial on 2026-12-30 used StrykerJS 10.3.0, the files of #532, and a clone with the install layout
that pnpm uses in CI, which has no global virtual store. The process could use 4 CPU threads.

| Scope                    | Mutants | Survivors | Time            |
| ------------------------ | ------- | --------- | --------------- |
| All of core, two runs    | 1,395   | 27        | 385 s and 392 s |
| The six files below      | 508     | 12        | 163 s           |
| Four of the six files    | 376     | 7         | 111 s           |
| `content-negotiation.js` | 85      | 0         | 50 s            |

- Both runs of core gave the same status for each mutant.
- 13 mutants of core have the status `RuntimeError`. The test file exits with code 1 before it
  reports a result, so the unit tests do detect them. Stryker gives the same status if its own test
  process stops, but the reason in the report is different.
- The six files have 7 timeouts in each run. Three reached the hit limit of Stryker, which does not
  depend on the clock. With a `timeoutMS` of 20,000 and not 5,000, the status counts were the same
  and the run took 181 s.
- With `thresholds.break: 100` and one `// Stryker disable all` comment, the score was `NaN` and
  Stryker exited with code 0.
- In two other runs with 12 CPU threads, one mutant that the tests usually kill timed out.
- In three recent CI runs on `main`, the slowest job took 165 to 171 seconds.

## Goals / Non-Goals

**Goals:**

- A pull request cannot add a survivor to a protected file without a visible change to a limit.
- The number of survivors in a protected file goes down over time.

**Non-Goals:**

- A mutation score for a package or for the repository.
- Limits for all of core. That takes more than two times as long as the slowest CI job.
- Protection of files whose tests need Bun or a server.

## Decisions

### A limit for each file

`scripts/mutation-survivor-limits.json` maps each protected file to its number of survivors:

```json
{
  "packages/core/src/content-negotiation.js": 0,
  "packages/core/src/fingerprint.js": 5,
  "packages/core/src/problem-json.js": 3,
  "packages/core/src/request-flow.js": 3,
  "packages/core/src/request-identity.js": 0,
  "packages/core/src/stored-response.js": 1
}
```

These files decide which requests are the same operation and which response the client gets. A test
of the scripts can write its own file.

Alternatives:

- Fail for survivors on changed lines. Rejected: it does not find a survivor that a deleted test
  causes, and it fails for an old survivor on a line that the author touches.
- Record each survivor. Rejected: the line and the text of a survivor change with the code, so
  authors must update the record in changes that add no survivor.
- Compare with a run on the base of the pull request. Rejected: it takes two times as long, and it
  permits a slow increase if a survivor gets to `main`.

### More and fewer survivors are both a failure

If a file has fewer survivors than its limit, a later change can add one and pass. The command thus
fails and gives the new limit. It does not write the file, because CI cannot commit the change and
an author must see it.

### The script counts the survivors in the report

`Survived` and `NoCoverage` count as survivors. `Killed` and `Timeout` count as detected. A
`RuntimeError` counts as detected only if its reason says that the tap process exited with code 1, or
with code 13, which Node.js gives when a top-level `await` never settles. Each other `RuntimeError`, `Ignored` and each other status are a failure, because the result of that
mutant is unknown.

The run uses a `timeoutMS` of 20,000. A timeout can hide a survivor, and a longer limit makes this
less probable on a slow runner. The command prints the location of each timeout that did not reach
the hit limit, also when it passes.

Alternative: a failure for each timeout by the clock. Rejected: four mutants of the six files always
time out, because the tests wait for a response that never comes.

Alternative: `thresholds.break`. Rejected: it applies to a full run and not to each file, and it
accepts a file in which all mutants are ignored.

### No ignore comments in protected files

A mutant that no test can detect is part of the limit, so an ignore comment is not necessary.
Stryker applies such a comment to all mutants of a mutator on a line, also to those that the tests
detect. The current guide already says not to add these comments.

The cost is that the source does not give the reason for a survivor. The author gives it in the pull
request that changes the limit.

### A separate script and an option

`pnpm test:mutation:protected` runs `node scripts/mutation-test.js --protected`. The option gives
the files to the scope selection as explicit paths, so the check for absent files, the sandbox and
the cleanup do not change. The option together with a path is an error. If the list is empty, the
command says so and exits with code 0 before the scope selection. Without this rule, the empty list
selects the changed lines, and the CI checkout has no `origin/main` to compare with.

Alternative: `pnpm test:mutation` fails for protected files. Rejected: the exit code then depends on
the files that changed, and the usual run is information.

### One CI job for pull requests that change code

The `changes` job gets a new output `mutation`. It is true for a pull request that changes more than
documentation. A new job `mutation` runs `pnpm test:mutation-script` and then
`pnpm test:mutation:protected` with Node.js 24 if the output is true. The required job `ci` lists
the new job in `needs`, and accepts that it is skipped only if the output is false.

Without the first command, a defect in the scripts can make the gate pass.

The `mutation` job needs only `changes`. The test jobs also wait for `lint`, `commitlint`, `fallow`
and `spec-consistency`. The mutation job is probably the slowest job, so the same wait makes the
result of each pull request later. The cost is a full mutation run also when one of these checks
fails.

Alternative: run only if `packages/core` changes. Rejected: a change to the lockfile, the scripts or
the test configuration can also let a mutant survive.

The job does not run on `main`, where `release.yml` calls the same workflow. Branch protection does
not require an up-to-date branch, so two pull requests can each lower the same limit from 3 to 2.
Git merges the equal edits, and `main` then has 1 survivor and a limit of 2. A wrong limit is not a
reason to stop a release.

The `release` job in `release.yml` gets a condition that requires only the success of `ci`. Without
it, GitHub applies the skip of the mutation job to
[all jobs in the dependency chain](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#jobsjob_idneeds),
and possibly publishes nothing without an error. A pull request cannot test this.

Alternative: require an up-to-date branch before a merge. Rejected: it adds a CI run to each merge
for a rare case.

### No local gate

The hooks and `pnpm verify` do not run the command, because it adds more than two minutes. An author
can thus pass `pnpm verify` and fail in CI. `AGENTS.md` and `CONTRIBUTING.md` tell the author to run
the command after a change to a package that has a protected file.

## Risks / Trade-offs

- [An author removes one survivor and adds another in the same file] → The number stays the same and
  the command passes. The usual run of `pnpm test:mutation` shows the new survivor.
- [The author raises a limit instead of a test] → The change is in the diff, and the guide requires
  the reason in the pull request.
- [A slow runner turns a survivor into a timeout] → If the survivor is new, the command passes and
  the next run without the timeout fails. If it is old, the command fails and asks for a lower
  limit. The longer time limit makes both less probable, the output shows the timeouts, and the
  guide says to run the command again before a change to a limit.
- [Two pull requests change the same limit, and `main` gets a wrong one] → The next pull request
  that changes code fails. A pull request that corrects the limit repairs it.
- [An author moves code from a protected file to a new file] → The command asks only for a lower
  limit. The guide tells the author to add the new file to the list.
- [A test with random input detects a mutant in some runs only] → An author adds a file only after
  three runs with the same number of survivors.
- [Each file makes the job longer] → The guide tells the author to give the time of the job in the
  pull request that adds a file.
- [A hosted runner is slower than the trial] → Task 3.1 sets a time limit, and the draft pull
  request shows the real time. If it is much longer than the slowest job, remove `fingerprint.js`
  and `request-identity.js` from the list.
- [A Stryker upgrade adds a mutator] → The versions are exact, so the limits change only in the pull
  request of the upgrade.
- [An urgent fix adds a survivor] → The author raises the limit in the same pull request and gives
  the reason.

## Migration Plan

Merge after #531 and #532. To go back, remove the CI job. The command can stay.
