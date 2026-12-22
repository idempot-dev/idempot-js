# Tasks

Commits 1 to 5 land in order on one branch. Each is green on its own, because
the repository requires it and because the release analysis reads the history
commit by commit.

## 1. Deno Redis and MySQL adapters (commit 1)

- [x] 1.1 Delete `packages/stores/redis/deno-redis.js` and `packages/stores/mysql/deno-mysql.js`. The matching `types/deno-*.d.ts` declarations are untracked build output; remove any that exist in the working tree. Verify with `git status --short` that only the two adapter deletions show and no other file moved.
- [x] 1.2 Delete the tests that exercised those adapters: `tests/runtime/deno/redis.test.js`, `tests/runtime/deno/redis-test-helpers.js`, `tests/runtime/deno/mysql.test.js`, and `tests/runtime/deno/mysql-test-helpers.js`.
- [x] 1.3 Remove the `./deno-redis.js` and `./deno-mysql.js` export entries and the matching `files` entries from the two `package.json` files, and drop `deno-redis.js` and `deno-mysql.js` from the two `tsconfig.json` `include` arrays. Also drop `packages/stores/redis/deno-redis.js` from the `lint` and `lint:fix` scripts in the root `package.json`, because ESLint fails on a pattern that matches no file. Verify with `node -p "Object.keys(require('./packages/stores/redis/package.json').exports)"` and the same command for mysql that each prints only `.`, and with `pnpm run lint` exiting zero.
- [x] 1.4 Reword the comment on `packages/stores/redis/node-redis.js` that cites `deno-redis` as the behaviour it matches. Verify with `rg -n 'deno' packages/stores/redis/node-redis.js` that it returns no match.
- [x] 1.5 Delete `examples/deno-redis-app.js` and the `test:deno:redis` script in the root `package.json`. The example imports the adapter this commit removes, and fallow fails an unresolved import while it survives. Verify with `npx fallow dead-code` green.
- [x] 1.6 Verify the group: `pnpm run check`, `pnpm run test:verify-coverage`, and `git show --stat --name-only HEAD` showing only `packages/stores/redis/`, `packages/stores/mysql/`, `tests/runtime/deno/`, `examples/deno-redis-app.js`, and the root `package.json`.

## 2. Deno SQLite adapter and the Deno test job (commit 2)

- [x] 2.1 Delete `packages/stores/sqlite/deno-sqlite.js` and `tests/runtime/deno/sqlite.test.js`.
- [x] 2.2 Drop `deno-sqlite.js` from the `files` array in `packages/stores/sqlite/package.json`. Verify with `cd packages/stores/sqlite && npm pack --dry-run 2>&1` that the file list holds no `deno-sqlite.js`, and with `node -p "Object.keys(require('./packages/stores/sqlite/package.json').exports)"` that it prints only `.`.
- [x] 2.3 Remove the `deno` job from `.github/workflows/ci.yml`, the remaining `test:deno` and `test:deno:sqlite` scripts from the root `package.json`, and `examples/deno-sqlite-app.js`. The example imports the adapter this commit removes; the job and `test:deno` run `deno test tests/runtime/deno/`, which this commit leaves with no test files. Verify with `rg -n 'deno' .github/workflows/ci.yml` and `rg -n 'test:deno' package.json` returning no match.
- [x] 2.4 Verify the group: `pnpm run check`, `pnpm run test:verify-coverage`, and `git show --stat --name-only HEAD` showing only `packages/stores/sqlite/`, `tests/runtime/deno/sqlite.test.js`, `examples/deno-sqlite-app.js`, `.github/workflows/ci.yml`, and the root `package.json`.

## 3. JSR manifests (commit 3)

- [x] 3.1 Delete all ten `jsr.json` files under `packages/`. Verify with `git ls-files '*jsr.json'` that it prints nothing.
- [x] 3.2 Verify the group: `pnpm run check` and `git show --stat --name-only HEAD` showing only `jsr.json` paths, no source file.

## 4. Tooling and config (commit 4)

- [x] 4.1 Delete `deno.json`, `deno.lock`, `.eslintignore`, and `tests/runtime/deno/deno.json`.
- [x] 4.2 Remove the `deno` entry from `mise.toml`. Verify with `rg -n 'deno' mise.toml` returning no match.
- [x] 4.3 Remove the Deno references from the remaining configuration: the `"**/deno-*.js"` exclude in `.taprc`, the `Deno: "readonly"` global in `eslint.config.js`, the `@db/redis`, `mysql`, and `sqlite` entries and their comment in `fallow.toml`, the `tests/runtime/deno/deno.json` branch of `.husky/pre-commit`. Verify with `npx fallow dead-code` that the dead-code gate stays green with the allowlist entries removed.
- [x] 4.4 Add `@idempot/core` to the root `devDependencies` and regenerate `pnpm-lock.yaml` with `pnpm install`. The root `deno.json` import map, deleted in this commit, resolved that specifier for `tests/integration/shared/lost-race-store.js`. Verify with `npx fallow dead-code` green and `node -p "require('./package.json').devDependencies['@idempot/core']"` printing `workspace:*`.
- [x] 4.5 Verify the group: `pnpm run check`, `pnpm run test:verify-coverage`, and `git ls-files | xargs rg -c -i deno` printing only `pnpm-lock.yaml` (two third-party `engines:` lines, which stay).

## 5. Documentation (commit 5)

- [x] 5.1 Update the runtime claims: the `README.md` runtime row, `ARCHITECTURE.md` (four sites), `CONTRIBUTING.md` (script table and CI list), `context7.json`, and `examples/README.md`. Verify each file with `rg -n -i deno <path>` returning no match.
- [x] 5.2 Update the documentation site under `docs/`: `index.md` frontmatter title and hero text, `guide/installation.md` description, requirements line, runtime matrix row and footnote, `guide/configuration.md` runtime table and both expiration-policy sentences, `frameworks/hono.md`, `public/llms.txt`, and the description, keywords, and JSON-LD `operatingSystem` in `.vitepress/config.mjs`. Verify with `rg -n -i deno docs/` returning no match.
- [x] 5.3 Update the three store pages: remove the Deno sections from `docs/stores/redis.md`, `docs/stores/mysql.md`, and `docs/stores/sqlite.md`, and the equivalent sections from `packages/stores/redis/README.md`, `packages/stores/mysql/README.md`, and `packages/stores/sqlite/README.md`. Remove the mysql note that contrasts `hostname/username/db` with `host/user/database`, since that divergence existed only between the two adapters.
- [x] 5.4 Verify the group: `rg -n -i deno --glob '!pnpm-lock.yaml'` returning no match across the tracked tree, `pnpm run lint:links` green, and `pnpm run docs:build` green.

## 6. Integration (before the PR)

- [x] 6.1 Verify the release analysis: `git log --oneline origin/main..HEAD` shows the five commits with the types from design.md, and no commit typed `chore`, `refactor`, `docs`, or `ci` carries a `!` or a `BREAKING CHANGE` footer.
- [x] 6.2 Verify attribution: run `git show --name-only --oneline` over the five commits and confirm no `feat!` commit touches a package directory other than `packages/stores/redis/` or `packages/stores/mysql/`.
- [x] 6.3 Open the draft PR with the commit range and confirm CI lists no Deno job and every remaining job passes.
- [x] 6.4 Run `npm pack --dry-run` in `packages/stores/redis` and `packages/stores/mysql` and confirm the file lists hold no Deno artifact. Task 2.2 covered the SQLite store only; a generated `types/deno-*.d.ts` can survive an incremental build and ship through the `types` directory.

## Workflow follow-up

- Merge with a merge commit or rebase, never squash: the release analysis reads the five commits individually, and a squash merge leaves SQLite no minor for the tarball removal.
- After review and merge, confirm the release publishes `@idempot/redis-store` 2.0.0, `@idempot/mysql-store` 2.0.0, and `@idempot/sqlite-store` 1.2.0, and that the release notes name the two removed subpaths.
- Archive this change with `/opsx-archive` once the release is published.
