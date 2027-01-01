# Spec Delta

## ADDED Requirements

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

## MODIFIED Requirements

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
