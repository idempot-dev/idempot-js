# Tasks

Implement [the spec](specs/bun-sql-connection/spec.md) with the approach in [the design](design.md). Work on the branch `fix/bun-sql-scheme-detection`. Every commit must be green.

The integration tests need a MySQL and a PostgreSQL server with the users of `scripts/container.sh`. In the commands below, `<ports>` stands for `MYSQL_PORT=<port> POSTGRES_PORT=<port>`.

## 1. Pin the current behavior

No existing test asserts the detected type. Put these tests in one commit before the change. They assert what the store does now, also where it is wrong. Commit: `test(bun-sql-store): pin the detection of the database type`.

- [x] 1.1 In `tests/runtime/bun/bun-sql.test.js`, add a table test that asserts the results of `isSqliteConnection()`, `isMySqlConnection()` and `isPostgresConnection()` for each string. Include the strings in the table of the design, each scheme in the spec, `MYSQL://`, a space before `mysql://`, `:memory:`, `sqlite://app.db`, `file://data.db`, `app.sqlite3`, `mysql:3306/app`, `mysql:root@db/app`, `postgres:pass@host/app`, `http://u:p@postgres:5432/app`, `user:pass@postgres:5432` and no string. Verify that `bun test tests/runtime/bun/bun-sql.test.js` passes on the unchanged store.
- [x] 1.2 In the same file, use `replaceConnections()` to record the statements of one `lookup()` for `mysql://u:p@h/postgres_app` and for `postgres://u:p@h/mysql_import`. Assert the mixed SQL that the design describes. Verify with the same command.

## 2. Detect the type from the scheme

These tasks are one commit: `fix(bun-sql-store): detect the database type only from the scheme`. The message body must list the connection strings that stop working, as in the proposal, and how to correct them.

- [x] 2.1 Change the three detection methods in `packages/stores/bun-sql/index.js` (decisions 1 and 2). Change the expected values of the tests from 1.1 and 1.2. Verify that each string has exactly one type, that the `mysql://` lookup sends no `$1`, and that the `postgres://` lookup sends no `SHOW INDEX`, no `?` placeholder in the `DELETE` and no backticks.
- [x] 2.2 In `tests/runtime/bun/bun-sql.test.js`, create stores with files in a temporary directory: `postgres-cache.db`, `sqlite://` with the path of `mysql-cache.db`, and `idempotency-cache`. Verify that a claim is in the file after the store closes and a second store opens the file. Also verify that the constructor throws for `user:pass@postgres:5432/app` and `mysql:3306/app`. Remove the directory in the teardown.
- [x] 2.3 Add the warning to the constructor (decision 3). In `tests/runtime/bun/bun-sql.test.js`, verify each scenario of the warning in the spec, in a temporary directory. Verify that the log does not contain the password, and that `:memory:` and no string cause no warning.
- [x] 2.4 In `tests/runtime/bun/bun-sql-integration.test.js`, create a MySQL database with `postgres` in its name and a PostgreSQL database with `mysql` in its name. Give each name a unique part. For MySQL, connect as `root` with `allowPublicKeyRetrieval: true`, as the test for the `latin1` database does. In the teardown, close the store and drop the database. On PostgreSQL, use `DROP DATABASE ... WITH (FORCE)`, because `close()` does not wait for the connections that create the indexes. Claim, complete and look up a key in each. Verify that both tests fail on the store before 2.1 and pass after it, with `<ports> bun test tests/runtime/bun/bun-sql-integration.test.js`.
- [x] 2.5 Update the section "Connection String Formats" in `docs/stores/bun-sql.md` and `packages/stores/bun-sql/README.md`. List all schemes from the spec, say that each other string is a SQLite path, and say that a server address needs a scheme with `://`. Keep the note about `allowPublicKeyRetrieval` in the README. Verify that the table and the new sentences are the same in both files, and that `pnpm docs:build` passes.

## 3. Correct the example application

- [x] 3.1 In `examples/bun-sql-app.js`, get the type for the log message from the fields of the store (decision 4). Verify that `bun test tests/runtime/bun/examples.test.js` passes. Start the example with `DATABASE_URL=./postgres-cache.db` in a temporary directory, and verify that it prints `Using SQLite storage`. Commit: `fix(examples): show the database type that the store uses`.

## 4. Check the complete change

- [ ] 4.1 With the test services active, run `<ports> pnpm run verify`. Verify that it passes and that the coverage gate reports 100%. The gate does not include the Bun SQL store, so also run `<ports> pnpm test:bun:coverage`, and verify that each line of the detection has a test.

## Workflow follow-up

- After the release, ask the maintainer to approve an upgrade note for the GitHub release of `@idempot/bun-sql-store`. The note lists the connection strings that stop working and how to correct them.
- Archive the change on the same branch, then run `openspec list`.
