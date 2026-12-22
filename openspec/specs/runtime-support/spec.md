# runtime-support Specification

## Purpose

Defines which runtimes the published packages support, the channel they ship through, and the rule that a package exposes only adapters that run on a supported runtime. It keeps the documented claims, the export maps, and the shipped files in agreement.

## Requirements

### Requirement: Declared runtimes

The published packages SHALL support Node.js and Bun. Documentation MUST NOT claim support for another runtime, and MUST NOT give a runtime-specific import path for one.

#### Scenario: Runtime matrix names supported runtimes only

- **WHEN** a reader opens the installation guide
- **THEN** the runtime matrix lists Node.js and Bun and no other runtime

#### Scenario: Removed runtime leaves no documented import path

- **WHEN** any documentation file is searched for a runtime-specific adapter import
- **THEN** no match exists for a runtime outside the declared set

### Requirement: Distribution channel

Packages SHALL ship through npm only. A package MUST NOT carry a JSR manifest, and no module MUST import a `jsr:` or `deno.land` specifier.

#### Scenario: No package carries a registry manifest

- **WHEN** the repository tree is searched for `jsr.json`
- **THEN** no file matches

#### Scenario: No module targets a non-npm registry

- **WHEN** the packages' sources are searched for `jsr:` or `deno.land` imports
- **THEN** no file matches

### Requirement: Export map agreement

Every subpath a package documents MUST resolve through that package's export map, and an export map MUST NOT list an adapter for an undeclared runtime.

#### Scenario: Documented subpath resolves

- **WHEN** a package's documentation gives an import path below the package root
- **THEN** the package's export map contains that subpath

#### Scenario: Shipped file matches the export map

- **WHEN** a package publishes a module that no export map entry names
- **THEN** that module is not listed for removal without a version bump that matches its visibility
