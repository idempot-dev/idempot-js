# Design

## Context

See `proposal.md` for the motivation. These facts shape the approach:

- `.taprc` already excludes `**/deno-*.js` from the 100% coverage gate, so deleting those files cannot move the gate. `.eslintignore` holds one line, the Deno test directory.
- Only `packages/stores/redis/node-redis.js` refers to a Deno adapter outside the files being deleted: a comment says the fingerprint index is non-unique, "matching the SQL stores and deno-redis".
- Releases run through `multi-semantic-release@3.1.0` with a single `release.config.cjs` at the repository root. `lib/getCommitsFiltered.js` runs `git log <range> -- <package-relative-path>`, so a commit reaches only the packages whose directory it touched.
- `release.config.cjs` passes custom `releaseRules` to `@semantic-release/commit-analyzer@13.0.1`.
- `@idempot/sqlite-store@1.1.0` publishes `exports: { "." }`, while its tarball contains `deno-sqlite.js`.
- `main` has no required status checks, so removing the Deno CI job cannot block a merge.
- The two `deno` hits in `pnpm-lock.yaml` are `engines:` metadata from third-party packages, not our dependencies.

## Goals / Non-Goals

**Goals:**

- No Deno reference survives in code, configuration, tests, examples, or documentation.
- Each package reaches a version number that matches what its consumers observe.
- Every commit in the change is green on its own, so the history survives a bisect.

**Non-Goals:**

- A Deno compatibility shim, or a note that the npm packages may work on Deno.
- A JSR publishing pipeline, before or after this change.
- Changing the coverage gate or the Bun and Node test jobs.

## Decisions

### Hard removal, no deprecation window

Deprecation buys time for consumers to migrate, and no consumer can migrate: the adapters are the only Deno path. A deprecation period would also leave the `deno.land/x` imports in the tree, and those imports are what stopped resolving.

Alternative considered: keep the adapters and mark them deprecated in documentation. Rejected, because it preserves code no test exercises on a runtime the CI job that ran it is being deleted with.

### Delete all ten JSR manifests

`jsr.json` is read only by `deno publish`. Nothing invokes it, and `jsr.io/@idempot/*` returns 404 for the five scopes probed, so the manifests describe a distribution that never happened. Deleting them is cleanup, not a compatibility decision.

### The root declares `@idempot/core`

The root `deno.json` import map resolved `@idempot/core` to
`packages/core/src`, which hid an undeclared workspace import in
`tests/integration/shared/lost-race-store.js`. Deleting the map makes fallow
report that import as an unlisted dependency, so the root declares
`@idempot/core` in `devDependencies` and the lockfile follows. The root
package is private, so no package ships this. The alternative, a `fallow.toml`
allowlist entry, would hide a real import instead of declaring it.

### Five commits, ordered by dependency

```
  1  feat(stores)!: remove the Deno Redis and MySQL store adapters
  2  feat(stores): remove the Deno SQLite store adapter
  3  chore: drop the JSR manifests
  4  chore: drop the Deno tooling and config
  5  docs: remove Deno from the documentation
```

Three constraints fix this split.

`multi-semantic-release` attributes a commit by path, so the split controls which package takes which version. Commit 3 deletes a manifest inside each of ten package directories. Placing it in commit 1 would give `core`, all three framework packages, `bun-sql`, and `postgres` a major bump for a file that never shipped. Commit 3 must stay a `chore` and stand alone.

Commits 1 and 2 also drop the code that names the removed adapters and
tests: `examples/deno-redis-app.js` and its `test:deno:redis` script leave in
commit 1, and `examples/deno-sqlite-app.js`, the remaining `test:deno*`
scripts, and the Deno CI job leave in commit 2. The examples import the
deleted adapters, and fallow fails an unresolved import while one survives.
The job and `test:deno` run `deno test tests/runtime/deno/`, which commit 2
leaves with no test files. `ci.yml` and the root `package.json` attribute to
no package, so the moves do not change the version split.

Commit 4 deletes files that the remaining configuration points at: the `.taprc` exclude, the ESLint `Deno` global, the `fallow.toml` dependency allowlist, and the pre-commit trigger. Committing the source files first, and the configuration that references them second, leaves no commit where the tooling names a path that no longer exists.

One exception: the root `lint` and `lint:fix` scripts name `packages/stores/redis/deno-redis.js` directly, and ESLint exits non-zero on a pattern that matches no file. That path leaves the scripts in commit 1, with the file it names, or commit 1 is red.

Commit 5 is last because the documentation should describe the tree as it is when the reader arrives, not a tree half converted.

### Commit types follow `releaseRules`, not the `!` marker

`commit-analyzer@13.0.1` applies custom rules first and consults its defaults only when no custom rule matched:

```
  index.js
    if (releaseRules) commitReleaseType = analyzeCommit(releaseRules, commit)
    if (isUndefined(commitReleaseType))
        commitReleaseType = analyzeCommit(DEFAULT_RELEASE_RULES, ...)
```

`release.config.cjs` maps `chore`, `refactor`, `docs`, `ci`, `build`, `test`, and scope `config` or `fallow` to `release: false`. Any of those types reaches `false`, which is not `undefined`, so the default `{ breaking: true, release: "major" }` rule never runs. `chore(stores)!:` produces no release at all. Only `feat` and `fix` reach the defaults, which is why commit 1 is `feat(stores)!:`.

The preset cannot rescue this either: `lib/load-parser-config.js` returns `loadedConfig.parser` merged with `parserOpts`, so `conventional-changelog-conventionalcommits` contributes parser options and no release rules.

### SQLite takes a minor, not a major

`@idempot/sqlite-store` declares `exports: { "." }`, so `@idempot/sqlite-store/deno-sqlite.js` throws `ERR_PACKAGE_PATH_NOT_EXPORTED` today. The file ships in the tarball and no specifier reaches it. A major would assert a break that no consumer can observe.

Alternative considered: no release for SQLite, leaving the package at 1.1.0. Rejected, because the tarball would keep a file the repository deleted, and the file would then disappear inside whichever patch release the package next took for an unrelated reason. A minor syncs the tarball now and signals the change honestly.

### Documentation edits remove contradictions, not just mentions

`docs/guide/configuration.md` repeats the expiration policy twice, and both copies end with "The Deno SQLite store is the exception: it removes all expired rows in one step". With the adapter gone, the exception has no referent, so both sentences go. `packages/stores/mysql/README.md` carries a note explaining that Deno uses `hostname/username/db` where Node uses `host/user/database`; that divergence existed because the two adapters wrapped different libraries, so the note goes with them. `packages/stores/redis/README.md` names a class, `DenoRedisIdempotencyStore`, that `deno-redis.js` never exported, so there is nothing to rename.

### Delete `.eslintignore`

Its only entry is `tests/runtime/deno/`. An empty ignore file outlives its purpose.

## Risks / Trade-offs

- A consumer imports `@idempot/redis-store/deno-redis.js` or `@idempot/mysql-store/deno-mysql.js` and breaks on upgrade → the major bump and the release notes name the removed subpaths. The last 1.x release remains installable, and Deno consumers must stay on it.
- A `feat!` commit that accidentally touches another package directory gives that package a major bump → commit 1 is limited to `packages/stores/redis/**` and `packages/stores/mysql/**`, checked with `git show --stat` before the PR opens.
- `fallow` flags a dependency after the `@db/redis`, `mysql`, and `sqlite` entries leave `ignoreDependencies` → run `npx fallow dead-code` at commit 4. Nothing imports those names once the adapters are gone.
- The lockfile keeps two `deno` hits, both third-party `engines:` metadata → leave them alone. Hand-editing them would desynchronise the lock from the registry. The `@idempot/core` devDependency adds one importers entry through `pnpm install`; that is the lock following `package.json`, not a hand-edit.
- Documentation links break after sections are removed → `pnpm run lint:links` and `pnpm run docs:build` at commit 5.

## Migration Plan

Release order follows the commit split; nothing deploys. The release analysis reads the five commits individually, so the PR merges with a merge commit or rebase. A squash merge collapses the attribution, and SQLite then takes no minor for the tarball removal. Deno consumers stay on the last 1.x release for the Redis and MySQL stores, and on 1.x for the SQLite store if they imported the file by path. Node and Bun consumers need no action, because no Node adapter changes.

Rollback is a revert of the merge commit. The one irreversible element is the published 2.0.0 artifacts: unpublishing is not available, so the release notes must carry the migration sentence.

## Open Questions

None.
