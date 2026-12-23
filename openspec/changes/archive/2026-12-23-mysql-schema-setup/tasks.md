# Tasks

Implement [the spec](specs/sql-store-schema/spec.md) with the approach in [the design](design.md). Work on the branch `fix/sql-store-schema-setup`. Every commit must be green.

Start the test services with `pnpm test:container:start`. They use the ports 3307 and 5433, but the Bun tests and the benchmarks have other defaults. In the commands below, `<ports>` stands for `MYSQL_PORT=3307 POSTGRES_PORT=5433`.

## 1. Pin the current behavior

Put these tests in commits before the changes. They assert what the stores do now, also where it is wrong. The commits with the fixes change the expected values.

- [x] 1.1 Add `tests/integration/mysql-store.test.js` for the MySQL store on a real server. Each test uses its own table name. Pin the results for: a missing table (`ER_NO_SUCH_TABLE`), a `JSON` column for `response_headers` (`lookup()` fails), a response of 70,000 bytes (`complete()` fails), and two keys that differ only in case (the second claim fails). Verify that `pnpm exec tap --disable-coverage tests/integration/mysql-store.test.js` passes on the unchanged store.
- [x] 1.2 In `packages/stores/mysql/mysql.test.js`, pin that the constructor opens no connection, and that a pool of the store has the default `connectTimeout` of `mysql2`. Verify that `pnpm exec tap --disable-coverage packages/stores/mysql/mysql.test.js` passes on the unchanged store.
- [x] 1.3 In `tests/runtime/bun/bun-sql.test.js`, pin that parallel first operations each run the setup, that a failed setup writes no log, and that the first operation waits for the indexes on PostgreSQL. Verify with `bun test tests/runtime/bun/bun-sql.test.js`.
- [x] 1.4 In `tests/runtime/bun/bun-sql-integration.test.js`, pin for MySQL that the store adds a missing index to an existing table, that a response of 70,000 bytes fails, that a lookup with another case returns the record, and that a lookup in a table with a `JSON` column fails. Verify with `<ports> bun test tests/runtime/bun/bun-sql-integration.test.js`.

## 2. MySQL store

Tasks 2.2 to 2.5 are one commit: `fix(mysql-store): create the missing table with a connection from pool.getConnection()`.

- [x] 2.1 Add `getConnection()` to the fake pool in `packages/stores/mysql/tests/mysql-test-helpers.js`. Its connections have `query()` and `destroy()`, and the fake records their statements. Verify that the existing tests of the package pass.
- [x] 2.2 Add the shared setup to `packages/stores/mysql/node-mysql.js` (decisions 1 and 2). Await it in `lookup()`, `startProcessing()` and `complete()` before each reads the clock. Verify with unit tests for: one setup for parallel operations, a new setup after a failure, the limit of 5 seconds with fake timers, a connection that arrives or fails after the limit, and the TTL after a wait.
- [x] 2.3 Look for the table with `SHOW INDEX`, and create it with its indexes (decisions 3, 4 and 5). Set the lock limit first, and start again after error 1205. Change the expected values of the tests from 1.1 for the missing table, the large response and the keys. Add integration tests for:
  - both indexes of a new table, and no log from a second instance
  - 12 instances that start together
  - another connection that needs 3 seconds to create the table
  - a user with only data privileges, and a missing table without the `CREATE` privilege
  - a `latin1` database with an emoji
  - `@@SESSION.lock_wait_timeout` in a pool of one connection, after a setup that succeeds and one that fails
  - no waiting statement 2 seconds after three failed setups. Block only the table of the test with `CREATE TABLE <name> AS SELECT SLEEP(30)` on another connection, and stop that connection in the teardown. Do not use a global lock, because the test files run in parallel on one server.
- [x] 2.4 Log a failed setup if its cause differs from the last one, and log the columns without an index on a table that exists. Verify with unit tests for the same cause twice, and for a missing privilege after a refused connection. Verify with integration tests for a missing index, an index with another name, a column that is only the second column of an index (which the store must log), and an unchanged table definition.
- [x] 2.5 Close the store in the order of decision 2. Verify with a real `mysql2` pool of one connection, against a local server that completes the handshake and then does not reply: `close()` during the setup ends, the waiting operations fail, and the store logs nothing. With the same server, verify that an operation succeeds after a stalled setup when the server replies again.
- [x] 2.6 Use parsed headers as they are in `parseRecord()` (decision 8). Change the expected value of the `JSON` test from 1.1, and verify that it passes together with the test for a text column. Commit: `fix(mysql-store): read response headers from a JSON column`.
- [x] 2.7 Set the default `connectTimeout` for pools of the store, and change the expected value from 1.2. Verify with unit tests that values at the top level, in `connection` and in the connection string have priority. Verify the recovery with a test against a local server that accepts connections and stays silent for 5 seconds. Commit: `fix(mysql-store): stop connection attempts after 4 seconds by default`.
- [x] 2.8 Remove `initMysqlSchema()` from the setup of the Express, Fastify and Hono tests, so that the store creates the table. Keep the helper for tests of tables from earlier versions. Verify that `pnpm test:integration` passes.
- [x] 2.9 Remove the `CREATE TABLE` statements and their comments from `bench/e2e.express-mysql.js`, `bench/e2e.fastify-mysql.js` and `bench/e2e.hono-mysql.js`. Run one `lookup()` before each measurement, so that the setup is not part of it. Read `MYSQL_PORT` in these files and in `bench/e2e.bun-bunsql-mysql.js`, with the default 3306, and update `bench/README.md`. Verify with `<ports> node bench/run.js --preset quick --no-results-file e2e.express-mysql e2e.fastify-mysql e2e.hono-mysql`, and with the same command in Bun for `e2e.bun-bunsql-mysql`.
- [x] 2.10 Update `docs/stores/mysql.md`, `packages/stores/mysql/README.md` and the column types in `ARCHITECTURE.md`. The guide must contain:
  - the `CREATE TABLE`, `ALTER TABLE` and `CREATE INDEX` statements, and the privileges
  - the connect limit, also for a pool that the application supplies, and the need for `getConnection()` and `utf8mb4`
  - one `lookup()` before the application accepts requests, and the time when the log appears

  Verify that each SQL statement runs as written on a real server, that the `ALTER TABLE` keeps the data of a table with the old documented types, and that `pnpm docs:build` passes.

## 3. Bun SQL store

- [x] 3.1 Move the statements of the setup to a second `SQL` instance, which one private method of `packages/stores/bun-sql/index.js` opens. Let the test doubles in both Bun test files replace that method. `recordCreates()` must record the statements of the setup connection. Verify with one test in which it records a `CREATE TABLE`, so that the tests that expect no `CREATE` statement can fail. Verify that both files pass.
- [x] 3.2 Add the shared setup (decisions 1 and 2) for PostgreSQL and MySQL, log failures as in 2.4, and give `CREATE TABLE` on PostgreSQL the lock limit (decision 3). Change the expected values from 1.3 for the parallel operations and the log. Verify with unit tests for the same cases as 2.2 and 2.4. Verify against a local server that does not reply to a query, with a pool of one connection: the next operation succeeds when the server replies again, and `close()` during the setup ends. Verify on PostgreSQL that no session waits after three setups with a blocked `CREATE TABLE`. Commit: `fix(bun-sql-store): limit the schema setup to 5 seconds and log its failures`.
- [x] 3.3 On MySQL, use the table and the statements of the MySQL store (decisions 3, 4 and 5), and log missing indexes instead of creating them. Change the expected values from 1.4 for the index, the large response and the keys. Verify in the integration file with the same cases as 2.3 and 2.4, except `tableName`. Commit: `fix(bun-sql-store): create MySQL tables with case-sensitive keys and room for large responses`.
- [x] 3.4 Use parsed headers as they are in `parseRecord()`, and change the expected value of the `JSON` test from 1.4. Verify with the integration file. Commit: `fix(bun-sql-store): read response headers from a JSON column`.
- [x] 3.5 On PostgreSQL, create the indexes after the setup (decision 6), and change the expected value from 1.3 for the wait. The existing integration tests look for the indexes directly after the first lookup. Change them: poll for the indexes with a time limit before they close the store, and keep the open write transaction open until the attempt to create the index ends. Verify with unit tests for: a creation without a reply, a limit for each index, names and cause in the log, a second look that fails, a connection that the server closes, and `close()` during the creation. Commit: `fix(bun-sql-store): create missing PostgreSQL indexes in the background`.
- [x] 3.6 Set the default `connectionTimeout` of 4 seconds, and add the option to `BunSqlIdempotencyStoreOptions`. Verify that a value from the application has priority with each of the four names in decision 2, and that the recovery works against a local server that stays silent for 5 seconds. Commit: `fix(bun-sql-store): stop connection attempts after 4 seconds by default`.
- [x] 3.7 Update `docs/stores/bun-sql.md` and `packages/stores/bun-sql/README.md`: the repair of a missing index for each database, the `ALTER TABLE` and `CREATE INDEX` statements for MySQL, the `connectionTimeout` option, one `lookup()` before the application accepts requests, and the additional connection. Verify that the MySQL statements are the same as in the MySQL guide, and that `pnpm docs:build` passes.
- [x] 3.8 After error `55P03`, try the setup of the table again until its limit ends, but not the creation of an index. If the connection is lost during `CREATE TABLE`, report that error. Verify on PostgreSQL with a transaction that commits the table late, and with one that stays open. Commit: `fix(bun-sql-store): wait while another instance creates the PostgreSQL table`.
- [x] 3.9 Do the same in `packages/stores/postgres/index.js` for at most 4 seconds. Verify with unit tests, and on PostgreSQL with a transaction that commits the table late. Commit: `fix(postgres-store): wait while another instance creates the table`.

## 4. Check the complete change

- [x] 4.1 With the test services active, run `<ports> pnpm run verify` and `pnpm bench:smoke`. Verify that all pass, and that the coverage gate reports 100%. The gate does not include the Bun SQL store, so also run `<ports> pnpm test:bun:coverage`, and verify that each new branch of that store has a test.
- [x] 4.2 Compare the finished behavior with sections 2.1 and 2.6 of `SPEC.md` and with the compliance section of the proposal. Verify that the proposal still names each deviation.

## Workflow follow-up

- Update the description of #330: the MySQL and Bun work, the new connect limits, and the issues that it fixes (#325, #326, #327, #328).
- After approval from the maintainer, add a note to #277 about the collation of `key`.
- Archive the change on the same branch, then run `openspec list`.
