# AGENTS.md

## Quality Requirements

**All commits must be green.** Every commit must pass all checks before being pushed.

**100% code coverage is required for shipped library code** (`packages/`, `tests/`, integration tests). This means:

- 100% of functions covered
- 100% of lines covered
- 100% of branches covered

Run `pnpm test:container:exec pnpm test:verify-coverage` before committing. When trying to learn which lines are uncovered, use `pnpm test:container:exec pnpm test:coverage`, which will report full coverage details for all files.

**Dev tooling is exempt from the coverage gate.** Directories such as `bench/` and `scripts/` are development tooling, not shipped library code: they stay outside the tap coverage gate (kept out of the `.taprc` `include:` allowlist), and they must not be given unit tests or pulled into the gate to satisfy the 100% rule. Dev tooling is verified by its own checks instead — for example `pnpm bench:smoke` verifies the benchmark harness. If you add a new dev-tool directory, keep it out of the `.taprc` `include:` globs and give it a smoke check or equivalent; do not restructure the coverage gate to accommodate it.

**All commits must pass linting and formatting checks:**

- ESLint must pass with no errors
- Prettier must pass with no formatting issues
- Commitlint must pass (conventional commit format)

**Never use `--no-verify` when committing.** This flag bypasses pre-commit hooks that enforce the coverage and linting requirements.

## Git Workflow

**All changes go through a branch and a draft PR, regardless of size.** Never push directly to `main`. If a push reports "bypassed rule violations", the branch protection rule applies: stop and open a draft PR instead. Admin override is not permission.

## Architecture

- **Language**: JavaScript with JSDoc
- **Module System**: ESM (type: "module" in package.json, NodeNext module resolution)

**Important:** The codebase is in JavaScript. TypeScript definitions are offered as a convenience to consumers of the library. No code should be written in TypeScript

**Fix a wrong type at its source.** If a value has the wrong type, correct the JSDoc of the function that returns it. Use an inline cast (`/** @type {X} */ (value)`) only when the type is not ours to fix, for example when a third-party type is wrong or too wide.

## Containerization

The tests use Redis, Postgres and MySQL containers. `scripts/container.sh` runs them with **apple/container**, or with Docker if apple/container is not installed.

- With apple/container, run `container system start` first
- Run tests that need the servers with `pnpm test:container:exec <command>`, for example `pnpm test:container:exec pnpm verify`. The command gets the ports of the servers. With Docker, the default ports can belong to other projects
- With Docker, each worktree has its own containers. Run `pnpm test:container:stop` before you remove a worktree

## Package Manager

**pnpm is the required package manager for this project.** Always use `pnpm` instead of `npm` or `yarn`.

**Global virtual store** (enabled in `pnpm-workspace.yaml`):

- Each worktree's `node_modules` contains symlinks to a shared package store
- First `pnpm install` downloads packages; subsequent worktrees are nearly instant
- Minimal per-worktree disk overhead

### ESM Considerations

This project uses ESM (`"type": "module"`). The global virtual store relies on `NODE_PATH` for hoisted dependencies:

- Most packages work transparently
- If you see ESM import errors, check if the package uses undeclared dependencies
- Solutions: add to `packageExtensions` in pnpm-workspace.yaml, or use `@pnpm/plugin-esm-node-path`

## Spec Compliance

This library implements the [IETF Idempotency-Key Header draft specification](https://datatracker.ietf.org/doc/html/draft-ietf-httpapi-idempotency-key-header-07).

A local copy is available in `SPEC.md`.

**All plans and code changes MUST be evaluated for spec compliance.** Before
submitting code reviews or merging:

- Read the relevant sections of the spec
- Verify implementation matches the spec's requirements (MUST/SHOULD/MAY)
- Note any deviations and document why they exist
