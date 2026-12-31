# mutation-testing Specification

## Purpose

Shows contributors and coding agents which lines of package source no test protects. The result is
information for the author and the reviewer, except for protected files, whose survivor limits are a
gate in CI.

## Requirements

### Requirement: Changed lines are the default scope

Without arguments, the command MUST mutate only the lines of package source that differ from the
merge base with `origin/main`. Uncommitted changes and new files that git does not track MUST be in
scope. Tests, test helpers and type checks MUST NOT be mutated.

#### Scenario: Committed and uncommitted changes

- **GIVEN** a branch with one committed change and one uncommitted change to package source
- **WHEN** the command runs without arguments
- **THEN** the report contains mutants of both changes and of no unchanged line

#### Scenario: New file

- **GIVEN** a new source file that git does not track
- **WHEN** the command runs without arguments
- **THEN** all lines of the file are in scope

#### Scenario: No change to package source

- **GIVEN** a branch that changes only documentation or tests
- **WHEN** the command runs without arguments
- **THEN** it states that no package source changed, runs no test, and exits with code 0

#### Scenario: Change without mutants

- **GIVEN** a branch that only changes a comment or only deletes lines in package source
- **WHEN** the command runs without arguments
- **THEN** it states that the package has no mutants in scope and exits with code 0

#### Scenario: Base is not available

- **GIVEN** a clone without `origin/main`
- **WHEN** the command runs without arguments
- **THEN** it exits with a code other than 0 and names the missing base

### Requirement: Explicit paths select whole files

When the caller gives paths of source files, the command MUST mutate all lines of these files and
MUST ignore the changed lines of the branch.

#### Scenario: One file

- **WHEN** the caller gives the path of one source file of a package
- **THEN** the report contains mutants of that file only

#### Scenario: Path that is not package source

- **WHEN** the caller gives a path that does not exist or that is not package source
- **THEN** the command exits with a code other than 0 and names the path

### Requirement: Each package is tested with its own tests

The command MUST run the unit tests of the package that contains the mutated code. Imports between
workspace packages MUST resolve to the sandbox copies and not to the files of the checkout.

#### Scenario: Two packages changed

- **GIVEN** a branch that changes core and the Express adapter
- **WHEN** the command runs without arguments
- **THEN** the tests of core run against the mutants of core, and the tests of the Express adapter
  run against the mutants of that adapter

#### Scenario: Adapter imports core

- **GIVEN** a change to an adapter that imports core
- **WHEN** the tests of the adapter run in the sandbox
- **THEN** the adapter and its tests load the same sandbox copy of core

#### Scenario: Test filter in the environment

- **GIVEN** a shell that sets `TAP_GREP` to a pattern that matches no test
- **WHEN** the command runs
- **THEN** all unit tests of the package run

### Requirement: Survivors are information

Survivors MUST NOT change the exit code. The command MUST print the file, the line and the
replacement of each survivor, and MUST write a report that a program can read. A run that cannot
give a valid result MUST exit with a code other than 0.

#### Scenario: Survivors

- **GIVEN** a changed line that no test protects
- **WHEN** the command runs
- **THEN** it prints the survivor and exits with code 0

#### Scenario: Tests fail before mutation

- **GIVEN** a package with a unit test that fails
- **WHEN** the command runs for that package
- **THEN** it exits with a code other than 0 and names the test file

### Requirement: Limits of the result are visible

The command MUST name each package in scope that it cannot test, and a skipped package MUST NOT
change the exit code. For each store in scope whose unit tests use a fake client, the command MUST
state that the integration tests did not run. It MUST do so with and without survivors.

#### Scenario: Bun SQL store

- **GIVEN** a change to the Bun SQL store, which only Bun can test
- **WHEN** the command runs without arguments
- **THEN** it lists the package as skipped, with the reason, and exits with code 0

#### Scenario: Store with a fake client

- **GIVEN** a change to the Postgres, MySQL or Redis store
- **WHEN** the command prints the result
- **THEN** it states that the integration tests did not run and can detect more faults

### Requirement: The run does not change the checkout or shared state

The command MUST NOT change a file that git tracks, install dependencies, or write to the package
store that other checkouts share. It MUST remove its sandbox after a successful run, after a failed
run, and after an interruption with `SIGINT` or `SIGTERM`.

#### Scenario: Successful run

- **WHEN** a run ends
- **THEN** `git status` gives the same output as before the run, and the sandbox is absent

#### Scenario: Failed run

- **GIVEN** a package with a unit test that fails
- **WHEN** the command runs for that package
- **THEN** the sandbox is absent and the native modules of the checkout still load

#### Scenario: Interrupted run

- **GIVEN** a run that tests mutants
- **WHEN** the caller sends `SIGINT` or `SIGTERM`
- **THEN** the command exits with a code other than 0, and its sandbox and its test processes are
  absent

### Requirement: Mutation tests are not a gate

The git hooks, `pnpm verify` and CI MUST NOT run mutation tests or require a mutation score.

#### Scenario: Survivors on a branch

- **GIVEN** a branch with survivors
- **WHEN** the author commits, pushes and opens a pull request
- **THEN** no hook and no CI job fails because of the survivors

### Requirement: Instructions define how to handle survivors

The agent instructions MUST require one run before each handoff of a branch that changes package
source, and a report of the survivors. The testing guide MUST define three groups and the action for
each one: a missing test, redundant code, and a mutant that does not change behavior.

#### Scenario: Agent reads the instructions

- **WHEN** an agent reads `AGENTS.md` before a handoff
- **THEN** it finds the command, the rule to report survivors, the rule against source changes and
  ignore comments that only remove a mutant, and a link to the guide

#### Scenario: Author classifies a survivor

- **WHEN** an author opens the testing guide with a survivor
- **THEN** the guide gives the three groups, one example of each, and the action for each
