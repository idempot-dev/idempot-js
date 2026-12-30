# Design

## Context

See `proposal.md` for the motivation. A trial with StrykerJS 10.3.0 and Node 24.20.0 in a separate
clone, on 2026-12-30, gave the facts below. The machine has 12 CPU threads, and Stryker used 11 test
processes.

| Scope                            | Mutants | Survived | Time  |
| -------------------------------- | ------- | -------- | ----- |
| `request-flow.js`, 61 lines      | 42      | 2        | 21 s  |
| `content-negotiation.js`, 1 line | 8       | 1        | 16 s  |
| Express adapter                  | 41      | 3        | 22 s  |
| SQLite store                     | 39      | 1        | 31 s  |
| Postgres store, 61 lines         | 30      | 3        | 57 s  |
| Postgres store, `index.js`       | 178     | 16       | 178 s |
| Core, all files                  | 1,398   | 24       | 243 s |

- A second run of the `request-flow.js` range gave the same result for each mutant.
- The [tap runner](https://stryker-mutator.io/docs/stryker-js/tap-runner/) starts each test file as
  a process and treats a file as one test. Thus the initial run of the tests sets the minimum time:
  approximately 13 s for core and 14 s for a store.
- `pnpm-workspace.yaml` sets `enableGlobalVirtualStore`, so all checkouts on a machine share the
  installed packages, native modules included.

## Goals / Non-Goals

**Goals:**

- A result for a usual change in less than one minute on a developer machine.
- One command for people and for agents, with no setup.

**Non-Goals:**

- A comparison of mutation scores over time.
- Mutation tests that need Redis, Postgres, MySQL or Bun.

## Decisions

### A script selects the scope and starts Stryker one time for each package

`scripts/mutation-scope.js` finds the changed lines and groups them by package. It is a separate
module, so that its tests do not start Stryker. `scripts/mutation-test.js` writes one Stryker
configuration for each package to the directory of the run below `.stryker-tmp/`. It then runs
Stryker with each configuration, one after the other. After a successful run, it copies the report
to `reports/mutation/<package>.json`. Thus two runs at the same time cannot read the files of each
other. Stryker accepts
[line ranges](https://stryker-mutator.io/docs/stryker-js/configuration/#mutate-string) in `mutate`,
but it has no option for the lines that git reports as changed.

The lines come from `git diff --unified=0 --merge-base origin/main` and from the list of untracked
files. With one commit, this form compares the merge base with the working tree, so it includes
uncommitted changes. A second argument `HEAD` leaves them out. The script overrides the diff options
of the user, because options such as `diff.interHunkContext` add unchanged lines to a range. The
script does not fetch, because a test command must not use the network.

Alternatives:

- [Incremental mode](https://stryker-mutator.io/docs/stryker-js/incremental/) needs a full first run
  and a stored report. It also does not detect changes in files that are not mutated and not tests,
  such as the shared suites.
- One run with the tests of all packages increases the initial run from 13 s to 77 s. For
  `content-negotiation.js` it left the same number of survivors, five.

### Stryker gets a link step for the workspace packages

By default, Stryker links the `node_modules` directories of the checkout into its sandbox. The link
`@idempot/core` of an adapter then points to the checkout, while the shared suites load the sandbox
copy. The Hono tests failed in two of two runs with this default, and passed in two of two runs with
the link step.

The configuration sets `symlinkNodeModules: false` and uses `buildCommand` to run
`scripts/link-mutation-sandbox.js`. For each workspace package, this script links each dependency to
its real path. It links a workspace package to its sandbox copy. The command gives the script the
path of the checkout in an environment variable, because the script runs in the sandbox. Stryker
does not run `buildCommand` in a shell, so the value has no shell syntax.

Alternatives:

- `pnpm install` in the sandbox. Rejected: in the trial, an install with `--ignore-scripts` removed
  the `better-sqlite3` binding from the shared store, and the SQLite tests of the other checkouts
  failed. No step of this command runs a package manager.
- `inPlace: true` mutates the files of the checkout. Rejected: a process that stops at the wrong
  moment can leave mutants in the work of the author.

### The tap runner is loaded by its resolved location

The bare name `@stryker-mutator/tap-runner` does not resolve, because Stryker imports it from its
own location in the shared store. The command resolves the name with `import.meta.resolve` and gives
the result to Stryker. Thus the configuration does not contain an internal path of the package. The
two packages must have the same version.

### A table defines what can be tested

The script has one entry for each package, with an optional reason to skip it and an optional note.
Each JavaScript file of a package is source, if it is not a test, a test helper or a type check. The
`bun-sql` entry has a reason to skip it. The Postgres, MySQL and Redis entries have a note about the
integration tests, because their unit tests use fake clients. The command prints the note each time
the package is in scope, also when there are no mutants: a changed line in a Lua script or an SQL
statement of more than one line gives none. A source file in a package without an entry is an error,
so a new package cannot be left out without notice. This is important for the DynamoDB store, which
is on a branch.

### The exit code separates survivors from failures

`thresholds.break` stays `null`, so Stryker exits with code 0 when mutants survive. In the trial,
Stryker exited with code 1 when a test failed in the initial run, and with code 0 when a range had
no mutants. The script returns the highest exit code of the runs. A skipped package does not change
the exit code. The script prints the number of mutants for each package, so an empty result is
visible.

### The environment has no tap options

The tap runner gives its environment to the tests. With `TAP_GREP` set to a pattern without a match,
the trial skipped all tests of a file, reported each mutant as not covered, and exited with code 0.
The script removes all variables that start with `TAP_` from the environment of Stryker.

### The sandbox is small and temporary

Stryker does not ignore `.worktrees/` by default. In the primary checkout, that directory contains
other checkouts. `ignorePatterns` excludes all entries of the root that start with a dot, together
with `docs`, `bench`, `openspec` and `reports`. `cleanTempDir: "always"` removes the sandbox after a
failed run too.

Stryker does not remove the sandbox when a signal stops it. Thus each run has its own `tempDirName`
below `.stryker-tmp/`. On `SIGHUP`, `SIGINT` or `SIGTERM`, the script sends the signal to the
process group of Stryker, waits until it exits, and removes the directory of that run. In the trial
this left no file and no process. Two runs at the same time cannot remove the sandbox of each other.

### The guide is in the documentation, not in a skill

`docs/testing.md` has the guide, and `AGENTS.md` has the rule and a link. All contributors and
agents read these files. A skill works only in the tools that load it, and git does not track
`.agents/`.

## Risks / Trade-offs

- [An agent writes poor tests to remove survivors] → There is no target score. The guide permits
  survivors, and the agent reports them.
- [A mutant that covers more than the changed lines is not in the result] → Stryker mutates a node
  only if the range contains all of it. A change in the middle of a block does not mutate the block.
  The guide states this and gives the command for the full file.
- [Deleted lines leave nothing to mutate] → The command states that the package has no mutants in
  scope, and the guide states this limit.
- [`SIGKILL` leaves the sandbox] → No process can prevent this. Git ignores `.stryker-tmp/`, and the
  guide says that it is safe to delete.
- [A signal that only pnpm receives does not reach the script] → pnpm does not forward it. The run
  continues to its end and then removes the sandbox. Ctrl+C reaches all processes.
- [A timeout counts as detected, and a slow machine can cause one] → The report shows timeouts
  separately.
- [The result depends on an old `origin/main`] → The script prints the commit of the base.
- [Property tests use random input, so a result can change between runs] → The guide tells the
  author to run a file again before they act on a surprising result.
- [Nobody uses the command] → Removal is simple: delete the scripts, the two dependencies and the
  text.
