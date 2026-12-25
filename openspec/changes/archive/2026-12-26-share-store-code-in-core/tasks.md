# Tasks

In all groups, run `pnpm test:container:exec pnpm verify` before each commit.

## 1. Pin the current behavior

These tests must pass on the current stores, also where the behavior is wrong. Before you write a test, look for an existing one that already pins the point.

- [x] 1.1 In `packages/stores/sqlite/sqlite.test.js`, pin that a record with a status code and without headers has the headers `null`, and that a duplicate key in a user table with `UNIQUE` in place of `PRIMARY KEY` gives the error of the driver. Pin the same for a user table with `UNIQUE` on `fingerprint`. Also pin that a new table rejects an unknown status. Verify with `pnpm exec tap --disable-coverage packages/stores/sqlite/sqlite.test.js`.
- [x] 1.2 In `packages/stores/mysql/mysql.test.js`, pin that `expiresAt` is a string if the pool returns a string. Pin the text of the log for a missing index, with a custom `tableName`, and that there is no log after `close()`. In the test "names the lock as the cause when the setup stays blocked", count only the `SHOW INDEX` statements (5) and not all statements (6), because task 3.2 sends the `SET` statement again for each attempt. Verify with `pnpm exec tap --disable-coverage packages/stores/mysql/mysql.test.js`.
- [x] 1.3 In `packages/stores/postgres/postgres.test.js`, pin that a duplicate key error without a code reaches the caller unchanged. In `tests/integration/postgres-store.test.js`, pin that a new table rejects an unknown status, and that the store works with an existing table without the constraint and does not add it. Verify that both files pass with `pnpm test:container:exec`.
- [x] 1.4 In the tests of the MySQL and PostgreSQL stores, pin a lookup that finds the key in one row and the fingerprint in another row. Verify that the test fails if the store uses the first row for both.
- [x] 1.5 In `tests/runtime/bun/bun-sql-integration.test.js`, pin that a new PostgreSQL table accepts an unknown status, and that the store reads headers from a `JSON` and a `JSONB` column. Verify with `pnpm test:container:exec pnpm test:bun`.

## 2. Add the shared code to core

- [x] 2.1 Write the interface comments of the exports in `packages/core/src/sql-store.js`, then the code, as in decisions 1 to 5 of the design. Verify with `packages/core/tests/sql-store.test.js`, which must cover:
  - `toRecord`: no row, headers as text, as an object and absent, `expires_at` as a number and as text, and a record without a response
  - `selectRecords`: no rows, one row for both, one row for each, and two rows with the same fingerprint
  - `prepareMysqlTable`: a missing table, another error, a missing index, an index that has the column in second place, `Seq_in_index` as a number and as text, and no log after `close()`
  - `missingPostgresIndexes`: no index, one index and both indexes
  - `isDuplicateKeyError`: each code in `code` and in `errno`, each message without a code, another error, and a value that is not an error
- [x] 2.2 Add `./sql-store` to the export map of `packages/core/package.json`, and to the `paths` in `tsconfig.source.json` and `tsconfig.lint.json`. Verify with `pnpm check:types` and `pnpm lint`. These do not find a wrong `types` target, so also compile a file that imports the subpath with `NodeNext` and without `paths`, after `pnpm build`.
- [x] 2.3 Add the decision to "Key Design Decisions" in `ARCHITECTURE.md`, add the module to its directory tree and its core section, and name it in "Adding a New Storage Backend". Say in `docs/reference/core.md` and `packages/core/README.md` that the subpath is internal. Verify with `pnpm docs:build`.
- [x] 2.4 Commit tasks 2.1 to 2.3 with the type `feat(core)`, because core needs a release. Verify that `pnpm verify` reports 100% coverage before the commit.

## 3. Move SQLite, MySQL and PostgreSQL

Start after the release of core from group 2 is on npm. Verify with `npm view @idempot/core exports`. Make one commit for each store. Use the type `fix` if the commit changes a behavior from `proposal.md`, and `refactor` if not.

- [x] 3.1 Change `packages/stores/sqlite/index.js` to use `toRecord`, `SQLITE_SCHEMA` and `isDuplicateKeyError`, and delete its copies. Change the expected values from task 1.1 for the headers and for the two tables with `UNIQUE`. Verify that all other SQLite tests pass without edits.
- [x] 3.2 Change `packages/stores/mysql/node-mysql.js` to use `selectRecords`, `prepareMysqlTable`, `isDuplicateKeyError` and `MYSQL_LOCK_ERRORS`, and delete its copies. Change the expected value of `expiresAt` from task 1.2. Delete the tests of `parseRecord` that task 2.1 covers. Verify that all other MySQL tests pass without edits, and with `pnpm test:integration`.
- [x] 3.3 Change `packages/stores/postgres/index.js` to use `selectRecords`, `createPostgresTableSql`, `missingPostgresIndexes`, `isDuplicateKeyError` and `POSTGRES_LOCK_NOT_AVAILABLE`, and delete its copies. Change the expected value of the error without a code from task 1.3. Delete the tests of `parseRecord` that task 2.1 covers. Verify that all other PostgreSQL tests pass without edits, and with `pnpm test:integration`.
- [x] 3.4 In `docs/testing.md`, replace the example that uses the `parseRecord` test of the PostgreSQL store with a test that exists. Verify with `git grep parseRecord -- docs`, which must find nothing, and with `pnpm docs:build`.

## 4. Move Bun SQL

- [x] 4.1 Change `packages/stores/bun-sql/index.js` to use the shared code for all three databases, and delete its copies. Keep the PostgreSQL table without the constraint in this commit. Delete the test of `parseRecord` that task 2.1 covers. Verify that all other Bun tests pass without edits with `pnpm test:container:exec pnpm test:bun`. Commit with the type `refactor`.
- [x] 4.2 Use `createPostgresTableSql` in the Bun SQL store, so that a new table has the constraint. Change the expected value from task 1.5, and add a test for an existing table without the constraint. Verify with `pnpm test:container:exec pnpm test:bun`. Commit with the type `fix(bun-sql-store)`.
- [x] 4.3 In the Purpose of `openspec/specs/sql-store-schema/spec.md`, change "One requirement covers the PostgreSQL store" to say that the requirements that name the PostgreSQL store cover it. Verify with `openspec validate --specs --strict`.

## 5. Check the complete change

- [x] 5.1 Run `pnpm test:container:exec pnpm verify`, `pnpm test:integration` and `pnpm test:container:exec pnpm bench:smoke`. Verify that all pass.
- [x] 5.2 Run `pnpm exec fallow audit --quiet --base <commit before group 3>`. `pnpm check:audit` always compares with `origin/main`, so it does not work here. Read the output, because a duplicate gives only a warning and the exit code stays 0. Verify that it lists no new duplicate, and no duplicate of `parseRecord`. One new duplicate stays: the block that reports a conflict is now identical in the MySQL and PostgreSQL stores. The maintainer accepted it, because the check in the block is shared.
- [x] 5.3 Compare the test changes of groups 3 and 4 with `proposal.md`. Verify that each changed expected value belongs to a difference that the proposal names.

## Workflow follow-up

- Archive the change on the last branch of the stack, then run `openspec list`.
