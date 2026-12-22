# Proposal

## Why

The packages claim Deno support that does not work and was never distributed.

Three Deno store adapters import `deno.land/x` modules. Nothing else in `packages/` depends on a Deno API: the only runtime-sensitive import is `node:crypto`'s `randomUUID`, which Deno resolves. So the adapters are the whole of the support, and they have rotted:

- The root `deno.json` points at `./src/index.js` and `examples/deno-kv-app.ts`, and neither path exists.
- `@idempot/sqlite-store` stopped building `types/deno-sqlite.d.ts`.
- Its export map lists only `"."`, so `@idempot/sqlite-store/deno-sqlite.js` throws `ERR_PACKAGE_PATH_NOT_EXPORTED` — the import its own documentation gives.
- The Deno tests pin `deno.land/std@0.208.0`.
- The Redis documentation names a class, `DenoRedisIdempotencyStore`, that the module does not export.

Deno 2 entered maintenance and runs npm packages directly, so a parallel adapter set buys nothing. The npm packages record about five weekly downloads. `jsr.io/@idempot/*` returns 404 for every scope checked, and no workflow runs `deno publish`, so the ten `jsr.json` manifests have never shipped anything.

## What Changes

- **BREAKING** `@idempot/redis-store` drops the `./deno-redis.js` export, which removes a subpath that resolves in `1.0.8`.
- **BREAKING** `@idempot/mysql-store` drops the `./deno-mysql.js` export, which removes a subpath that resolves in `1.1.0`.
- `@idempot/sqlite-store` stops shipping `deno-sqlite.js`. Its export map never exposed the file, so this breaks no package consumer.
- Delete the ten `jsr.json` manifests. Nothing has published to JSR.
- Delete `deno.json`, `deno.lock`, `tests/runtime/deno/`, and the two Deno examples.
- Drop the Deno CI job and the Deno entries in `mise.toml`, `eslint.config.js`, `.taprc`, `fallow.toml`, `.eslintignore`, `.husky/pre-commit`, and the root `package.json` scripts.
- Declare `@idempot/core` in the root `devDependencies`: the root `deno.json` import map, deleted here, resolved that specifier for `tests/integration/shared/lost-race-store.js`.
- Remove Deno from every documentation file, including the runtime matrix, the site metadata, and the two expiration-policy notes that described the Deno SQLite store.

Not in scope:

- Re-adding Deno support, or a JSR publishing pipeline.
- A "the npm packages may work on Deno" note. Stating it without a test behind it is the claim that rotted here.
- The website repository. Two probes found no Deno claim there.

## Capabilities

### New Capabilities

- `runtime-support`: the runtimes the published packages support, the channels they ship through, and the rule that a runtime-specific adapter must not appear in a package's export map.

### Modified Capabilities

None. The repository has no specs yet, so no existing requirement changes.

## Impact

- Code: `packages/stores/{redis,mysql,sqlite}/deno-*.js`, `types/deno-{redis,mysql}.d.ts`, `tests/runtime/deno/` (6 files), `examples/deno-{redis,sqlite}-app.js`.
- Package metadata: the three stores' `package.json` and `tsconfig.json`, plus `packages/stores/redis/node-redis.js` (a comment cites `deno-redis` as the behaviour it matches).
- Configuration: `.github/workflows/ci.yml`, `mise.toml`, `.taprc`, `eslint.config.js`, `fallow.toml`, `.husky/pre-commit`, `.eslintignore`, root `package.json`.
- Documentation: 14 files under the repository root, `docs/`, and the three store packages.
- Releases: `@idempot/redis-store` 2.0.0, `@idempot/mysql-store` 2.0.0, `@idempot/sqlite-store` 1.2.0.
- Coverage gate: unaffected, because `.taprc` already excluded `**/deno-*.js`.
