# AGENTS.md

Read the [AI policy](AI-POLICY.md) and [contributor guide](CONTRIBUTING.md). The person who submits a change reviews the full diff and answers for it.

Lint, types, dead code, package boundaries, complexity, commit messages and 100% coverage are checked by the git hooks, `pnpm verify` or CI. This file contains only what they do not check.

## Working agreement

- For work beyond a typo, state your approach before you edit
- Keep the change focused. Leave unrelated refactors and reformatting alone
- Report what you ran, the results, and what you did not run
- Wait for the person to authorize each pull request, issue, or comment before you submit it
- Do not add agent credits to commits or pull request descriptions

## Verify

- Before you push, run `pnpm test:container:exec pnpm verify` one time, on the last commit. The hooks do not run the coverage, type, Cucumber or Bun checks, so a commit that passes them can still fail CI
- If the branch changes only `.md` files or files in `docs/`, run `pnpm verify:fast` instead. CI skips the test jobs for these changes
- Every commit must pass, not only the last one. CI tests only the result of the pull request. For the earlier commits, the pre-commit hook is sufficient: do not run the full `verify` on each one
- After a rebase or an autosquash, run `git rebase --exec "pnpm check && pnpm test:unit && pnpm check:types" origin/main`. Git does not run the pre-commit hook on the commits that it rewrites
- Run the full `verify` on each commit only if the commits change a shared interface in steps, for example one adapter in each commit
- To find uncovered lines, run `pnpm test:container:exec pnpm test:coverage`
- Before you hand off a branch that changes the source of a package, run `pnpm test:mutation` one time. Report each survivor and its group from [Mutation Tests](docs/testing.md#mutation-tests). Survivors do not block the handoff, except in [protected files](docs/testing.md#protected-files). Do not change the source or add an ignore comment only to remove a mutant
- If you change a package that has a file in `scripts/mutation-survivor-limits.json`, run `pnpm test:mutation:protected <folder>` before you push, with `core`, `frameworks` or `stores`. After a change to core, omit the folder. After a change to the SQLite store, run `stores` and `frameworks`. CI requires it, but no hook or `pnpm verify` runs it. If you raise a limit, give the reason in the handoff
- If you change `scripts/mutation-*.js` or `scripts/link-mutation-sandbox.js`, run `pnpm test:mutation-script`. CI runs it, but no hook or `pnpm verify` does
- If you change `bench/`, run `pnpm bench:smoke`. No hook, `pnpm verify` or CI job runs it
- Never use `--no-verify`

`bench/` and `scripts/` are development tools. Keep them out of the `include` list in `.taprc`, and give a new tool its own check.

## Git workflow

All changes go through a branch and a draft PR, regardless of size. Open the PR only after the person reads the full diff and asks you to open it. Never push directly to `main`. Branch protection does not stop administrators: if a push reports "bypassed rule violations", stop and ask the person to authorize a draft PR.

- Commit one logical change at a time. Include the test in the same commit as the behavior change
- Use `git commit --fixup <sha>` only for unpublished work. Autosquash before you hand off or push. Keep merge commits off the branch
- If the person authorizes a force-push, use `--force-with-lease`

## Code

- Write JavaScript with JSDoc, not TypeScript. No check rejects a `.ts` file
- If a value has the wrong type, correct the JSDoc of the function that returns it. Use an inline cast (`/** @type {X} */ (value)`) only when the type is not ours to fix
- Never log a full error from a store or a database client, because it can contain a password. Log `toLoggable(error)` from `@idempot/core`

## Where code and tests go

Read the applicable part of `ARCHITECTURE.md` before you change an adapter or a store.

- The request flow is in `packages/core/src/request-flow.js`. An adapter must not contain the header names `idempotency-key` and `accept`, a status code of the flow, or a call to the store
- The table definitions and row conversion of the SQL stores are in `packages/core/src/sql-store.js`. This module must not import a database driver
- The rules for a store are in `packages/core/src/store/interface.js`
- Release a change to an internal interface of core before an adapter or a store uses it
- Put a test of shared behavior in `packages/core/tests/framework-adapter-suite.js` or `packages/core/tests/store-adapter-suite.js`. The test file of a package contains only what is specific to that package. See `docs/testing.md`

## Containers

`scripts/container.sh` runs Redis, Postgres and MySQL with apple/container, or with Docker if apple/container is not installed.

- Run each command that needs a server with `pnpm test:container:exec <command>`, which supplies the ports
- With apple/container, run `container system start` first
- With Docker, each worktree has its own containers. Run `pnpm test:container:stop` before you remove a worktree

## Packages

Use `pnpm`. If tap fails with `weird thing got in the queue` after `pnpm add`, run `pnpm install --frozen-lockfile --force`.

## Spec compliance

The library implements [draft-ietf-httpapi-idempotency-key-header-07](https://datatracker.ietf.org/doc/html/draft-ietf-httpapi-idempotency-key-header-07). `SPEC.md` is a local copy.

If a plan or a change affects protocol behavior, compare it with the applicable sections of `SPEC.md`. Record each deviation and its reason. The Cucumber suite covers only the scenarios that it contains.
