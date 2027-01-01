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

In a run for changed lines or for paths that the caller gives, survivors MUST NOT change the exit
code. The command MUST print the file, the line and the replacement of each survivor, and MUST write
a report that a program can read. A run that cannot give a valid result MUST exit with a code other
than 0.

#### Scenario: Survivors

- **GIVEN** a changed line that no test protects
- **WHEN** the command runs without arguments
- **THEN** it prints the survivor and exits with code 0, also if the file is protected

#### Scenario: Tests fail before mutation

- **GIVEN** a package with a unit test that fails
- **WHEN** the command runs for that package
- **THEN** it exits with a code other than 0 and names the test file

### Requirement: Limits of the result are visible

The command MUST name each package in scope that it cannot test, and in a run for changed lines or
for paths that the caller gives, a skipped package MUST NOT change the exit code. For each store in
scope whose unit tests use a fake client, the command MUST state that the integration tests did not
run. It MUST do so with and without survivors.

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

The git hooks and `pnpm verify` MUST NOT run mutation tests. CI MUST test all protected files
when a pull request changes more than documentation, with one job for each folder in `packages/`, or
for each part of a folder that has parts, and MUST fail if one of these jobs fails. The result MUST
NOT stop a release from `main`. CI MUST NOT run mutation tests of other files or require a mutation
score for them.

#### Scenario: Survivors on a branch

- **GIVEN** a branch with survivors in files that are not protected
- **WHEN** the author commits, pushes and opens a pull request
- **THEN** no hook and no CI job fails because of the survivors

#### Scenario: New survivor in a protected file

- **GIVEN** a pull request that adds a survivor to a protected file and does not change its limit
- **WHEN** CI runs
- **THEN** the required check fails

#### Scenario: Change to documentation only

- **GIVEN** a pull request that changes only documentation
- **WHEN** CI runs
- **THEN** no mutation test runs, and the required check can pass

#### Scenario: Release from main

- **GIVEN** a limit on `main` that does not match the number of survivors
- **WHEN** the release workflow runs
- **THEN** no mutation test runs, and the limit does not stop the release

#### Scenario: Failure in one folder

- **GIVEN** a pull request that adds a survivor to a protected adapter
- **WHEN** CI runs
- **THEN** the job for `frameworks` fails, all other mutation jobs run to their end, and the required
  check fails

#### Scenario: Failure in one part

- **GIVEN** a pull request that adds a survivor to a protected file of `core/1`
- **WHEN** CI runs
- **THEN** the job for `core/1` fails, all other mutation jobs run to their end, and the required
  check fails

### Requirement: Instructions define how to handle survivors

The agent instructions MUST require one run before each handoff of a branch that changes package
source, and a report of the survivors. The testing guide MUST define three groups and the action for
each one: a missing test, redundant code, and a mutant that does not change behavior. The guide MUST
also define protected files: when to add a file, and when to change a limit.

#### Scenario: Agent reads the instructions

- **WHEN** an agent reads `AGENTS.md` before a handoff
- **THEN** it finds the command, the rule to report survivors, the rule against source changes and
  ignore comments that only remove a mutant, the command for protected files, and a link to the
  guide

#### Scenario: Author classifies a survivor

- **WHEN** an author opens the testing guide with a survivor
- **THEN** the guide gives the three groups, one example of each, and the action for each

#### Scenario: Author gets a survivor in a protected file

- **GIVEN** a survivor in a protected file that no test can detect
- **WHEN** the author opens the testing guide
- **THEN** the guide says to raise the limit in the same pull request and to give the reason there

### Requirement: Protected files have a survivor limit

The repository MUST have a list of protected files with a survivor limit for each file. A command
MUST mutate all lines of these files, and MUST exit with a code other than 0 if a file has more
survivors than its limit. It MUST then name the file, the limit, and the line and the replacement of
each survivor in that file.

#### Scenario: Same number of survivors

- **GIVEN** protected files that each have as many survivors as their limit
- **WHEN** the command for protected files runs
- **THEN** it exits with code 0

#### Scenario: New survivor

- **GIVEN** a protected file with a limit of 3, and a change that gives it a fourth survivor
- **WHEN** the command for protected files runs
- **THEN** it names the file, the limit and the four survivors, and exits with a code other than 0

#### Scenario: Deleted test

- **GIVEN** a branch that deletes the only test that detects a mutant of a protected file
- **WHEN** the command for protected files runs
- **THEN** it exits with a code other than 0, although the protected file did not change

#### Scenario: Two files of one package

- **GIVEN** two protected files of one package, one with a survivor more than its limit and one with
  a survivor fewer
- **WHEN** the command for protected files runs
- **THEN** it reports each file separately and exits with a code other than 0

### Requirement: A limit follows an improvement

The command for protected files MUST exit with a code other than 0 if a file has fewer survivors
than its limit. It MUST name the file and the new limit.

#### Scenario: Fewer survivors

- **GIVEN** a protected file with a limit of 3, and a new test that detects one of its survivors
- **WHEN** the command for protected files runs
- **THEN** it says to change the limit of the file to 2, and exits with a code other than 0

### Requirement: Detected mutants do not count as survivors

A mutant that a test detects, that times out, or that makes a test file exit with an error MUST NOT
count as a survivor. The command for protected files MUST show the number of timeouts and errors of
each file, and the location of each timeout that depends on the clock.

#### Scenario: Mutant that times out

- **GIVEN** a mutant of a protected file that times out
- **WHEN** the command for protected files runs
- **THEN** it does not count the mutant as a survivor, and shows it in the number of timeouts, also
  if the command passes

#### Scenario: Mutant that stops a test file

- **GIVEN** a mutant of a protected file that makes a test file exit before it reports a result
- **WHEN** the command for protected files runs
- **THEN** it does not count the mutant as a survivor, and shows it in the number of errors

#### Scenario: Test process that stops for a different reason

- **GIVEN** a mutant of a protected file without a result, because a signal stopped the test process
  or because the test runner crashed
- **WHEN** the command for protected files runs
- **THEN** it names the mutant and the reason, and exits with a code other than 0

### Requirement: Each protected file is tested

The command for protected files MUST exit with a code other than 0 if it cannot test a file of the
list in the selected folder or part, or if a comment makes Stryker ignore a mutant of the file.
Without a name, this applies to each file of the list. It MUST name the file and the reason.

#### Scenario: File is absent

- **GIVEN** a list with a file that was renamed or deleted
- **WHEN** the command for protected files runs
- **THEN** it names the file and exits with a code other than 0

#### Scenario: File in a package that is skipped

- **GIVEN** a list with a file of a package that the command cannot test
- **WHEN** the command for protected files runs
- **THEN** it names the file and exits with a code other than 0

#### Scenario: File without mutants

- **GIVEN** a protected file with a limit of 0 for which the report has no mutant
- **WHEN** the command for protected files runs
- **THEN** it names the file and exits with a code other than 0

#### Scenario: Ignored mutant

- **GIVEN** a protected file with a comment that ignores a mutant
- **WHEN** the command for protected files runs
- **THEN** it names the file and the line of the ignored mutant, and exits with a code other than 0

#### Scenario: Limit that is not valid

- **GIVEN** a list with a limit that is not a whole number of 0 or more
- **WHEN** the command for protected files runs
- **THEN** it names the file, tests no mutant, and exits with a code other than 0

#### Scenario: File outside the folders of packages

- **GIVEN** a list with a file that is not in a folder in `packages/`
- **WHEN** the command for protected files runs for one folder
- **THEN** it names the file, tests no mutant, and exits with a code other than 0

#### Scenario: Folder without a CI job

- **GIVEN** a package in a new folder in `packages/`, and no mutation job of CI that tests this folder
- **WHEN** the tests of the mutation scripts run
- **THEN** they fail and name the folder

#### Scenario: Part without a CI job

- **GIVEN** a folder with three parts, and no mutation job of CI that tests the third part
- **WHEN** the tests of the mutation scripts run
- **THEN** they fail and name the part

### Requirement: The list of protected files can be empty

With an empty list, the command for protected files MUST state that no file is protected, MUST exit
with code 0, and MUST NOT mutate other files.

#### Scenario: Last file is removed from the list

- **GIVEN** an empty list, and a branch that changes package source
- **WHEN** the command for protected files runs
- **THEN** it states that no file is protected, tests no mutant, and exits with code 0

### Requirement: Protected files can be tested by folder

The command for protected files MUST accept the name of one folder in `packages/`, and MUST then
mutate only the protected files in that folder. Without a name, it MUST mutate all protected files.
With a name that is not a folder with a package or a part of one, or with more than one name, it MUST
exit with a code other than 0.

#### Scenario: One folder

- **GIVEN** protected files in core and in a store
- **WHEN** the command for protected files runs for `stores`
- **THEN** it mutates only the file of the store, and a different number of survivors in the file of
  core does not change the exit code

#### Scenario: All folders

- **GIVEN** protected files in core and in a store
- **WHEN** the command for protected files runs without a name
- **THEN** it mutates both files

#### Scenario: Folder without a protected file

- **GIVEN** a list with files of core only
- **WHEN** the command for protected files runs for `stores`
- **THEN** it states that no file in the folder is protected, tests no mutant, and exits with code 0

#### Scenario: Name that is not a folder

- **WHEN** the command for protected files runs for `store`
- **THEN** it names the argument, the folders and the parts, tests no mutant, and exits with a code other than
  0, also if the list is empty

#### Scenario: List that is not valid in a different folder

- **GIVEN** a list in which a file of core is absent or has a limit that is not valid
- **WHEN** the command for protected files runs for `stores`
- **THEN** it names the file of core, tests no mutant, and exits with a code other than 0

#### Scenario: Skipped package in a different folder

- **GIVEN** a list with a file of core and a file of the Bun SQL store, which only Bun can test
- **WHEN** the command for protected files runs for `core`, and then for `stores`
- **THEN** only the run for `stores` names the file of the Bun SQL store and fails because of it

#### Scenario: Protected store with a fake client

- **GIVEN** a protected file of the Redis store
- **WHEN** the command for protected files prints the result of that store
- **THEN** it states that the integration tests did not run and can detect more faults

### Requirement: A folder can have parts

The protected files of a folder can be divided into parts. The command for protected files MUST
accept the name of one part, and MUST then mutate only the protected files in that part. Each
protected file of the folder MUST be in exactly one part. With the name of the folder, the command
MUST mutate the files of all its parts.

#### Scenario: One part

- **GIVEN** protected files in `core/1` and in `core/2`
- **WHEN** the command for protected files runs for `core/1`
- **THEN** it mutates only the files of `core/1`, and a different number of survivors in a file of
  `core/2` does not change the exit code

#### Scenario: Folder that has parts

- **GIVEN** protected files in `core/1` and in `core/2`
- **WHEN** the command for protected files runs for `core`
- **THEN** it mutates the files of both parts

#### Scenario: New file

- **GIVEN** a new protected file of core that no part names
- **WHEN** the command for protected files runs for the last part of core
- **THEN** it mutates the new file

#### Scenario: Part without a protected file

- **GIVEN** a list without a file of `core/1`
- **WHEN** the command for protected files runs for `core/1`
- **THEN** it states that no file in the part is protected, tests no mutant, and exits with code 0

#### Scenario: Part that does not exist

- **GIVEN** a folder with three parts
- **WHEN** the command for protected files runs for a fourth part of the folder, or for a part of a
  folder without parts
- **THEN** it names the argument and the names that it accepts, tests no mutant, and exits with a
  code other than 0

#### Scenario: List that is not valid in a different part

- **GIVEN** a list in which a file of `core/2` is absent
- **WHEN** the command for protected files runs for `core/1`
- **THEN** it names the absent file, tests no mutant, and exits with a code other than 0

#### Scenario: Part that names a file without a limit

- **GIVEN** a part that names a file that is not in the list of protected files
- **WHEN** the tests of the mutation scripts run
- **THEN** they fail and name the file
