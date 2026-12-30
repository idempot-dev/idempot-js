# Spec Delta

## ADDED Requirements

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
list, or if a comment makes Stryker ignore a mutant of the file. It MUST name the file and the
reason.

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

### Requirement: The list of protected files can be empty

With an empty list, the command for protected files MUST state that no file is protected, MUST exit
with code 0, and MUST NOT mutate other files.

#### Scenario: Last file is removed from the list

- **GIVEN** an empty list, and a branch that changes package source
- **WHEN** the command for protected files runs
- **THEN** it states that no file is protected, tests no mutant, and exits with code 0

## MODIFIED Requirements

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

### Requirement: Mutation tests are not a gate

The git hooks and `pnpm verify` MUST NOT run mutation tests. CI MUST run the command for protected
files when a pull request changes more than documentation, and MUST fail if that command fails. The
result MUST NOT stop a release from `main`. CI MUST NOT run mutation tests of other files or require
a mutation score for them.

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
