# Proposal

## Why

The MySQL store never creates its table, although its documentation says that it does ([#325](https://github.com/idempot-dev/idempot-js/issues/325)). On an empty database, each operation fails and the middleware answers `503`. The documented and created MySQL column types also cause faults:

- Replays fail if `response_headers` has the documented `JSON` type ([#326](https://github.com/idempot-dev/idempot-js/issues/326)).
- A response larger than 64 KB cannot be saved, and the key stays blocked until its TTL ends ([#327](https://github.com/idempot-dev/idempot-js/issues/327)).
- Keys that differ only in case are treated as the same key ([#328](https://github.com/idempot-dev/idempot-js/issues/328)).

The Bun SQL store has two related gaps in its setup. A setup query that gets no reply blocks operations without a limit, and the store does not log a failed setup. The PostgreSQL store already has a limit and a log ([#320](https://github.com/idempot-dev/idempot-js/pull/320)). This change ships in the same release, so that new MySQL tables have the correct columns from the start.

## What Changes

**MySQL store**

- Create the table with its indexes if the table is missing. Use the name in the `tableName` option.
- Look for the table first, so that a user with only data privileges can use a table that exists.
- If an index is missing on a table that exists, do not create it. Log the name of the column. An index counts if the column is its first column, whatever its name is.
- Run the setup with the first operation, also if several instances start together. Operations wait for it, for at most 5 seconds. The TTL of a claim starts after the wait.
- Log a failed setup, and run it again on a later operation. A setup that gets no reply does not keep its connection.
- In a pool that the store creates, stop a connection attempt after 4 seconds by default. The default of `mysql2` is 10 seconds.

**Bun SQL store**

- On PostgreSQL and MySQL, apply the same limit of 5 seconds to the setup of the table, and log a failed setup. Stop a connection attempt after 4 seconds by default, instead of 30 seconds.
- On PostgreSQL, let the operations continue before the store creates missing indexes. If the store cannot create an index, log its name. The PostgreSQL store already works this way. PostgreSQL still blocks writes, and thus lookups, while it builds an index.
- On MySQL, create the same table as the MySQL store, and apply the same rule for missing indexes. The store no longer creates an index on a table that exists.

**PostgreSQL store**

- If another instance needs more than 100 ms to create the table, try again for at most 4 seconds. Before, all operations that waited for the setup failed.

**Existing MySQL tables with a `JSON` column**

Both stores accept `response_headers` that the driver already parsed, so that these tables work without a migration.

**New MySQL tables in both stores**

- The table uses the `utf8mb4` character set, whatever the default of the database is.
- `key` uses a binary collation, so that keys are case-sensitive. Its length does not change.
- `response_headers` is `TEXT`, and `response_body` is `MEDIUMTEXT`.

**Documentation**

- Correct the column types in the MySQL guide and in `ARCHITECTURE.md`, and add the `CREATE TABLE` statement and the necessary privileges. State that the connection must use `utf8mb4`, which is the default of `mysql2`.
- Give the `ALTER TABLE` statements for existing tables in the guides of both stores.
- Correct the Bun SQL guide, which tells users to start the store again if an index is missing. On MySQL, users must run the `CREATE INDEX` statements that the guide gives.

The stores do not alter tables that exist. Those tables keep the 64 KB limit and the case-insensitive keys until an administrator changes them.

**Compliance with the IETF draft**

Section 2.1 of the draft defines the key as a String of RFC 8941, which is case-sensitive. New MySQL tables comply. Existing MySQL tables still treat keys that differ only in case as one key. This deviation stays because a change of the column can lock a large table, so an administrator must choose the time. Section 2.6 says that the resource SHOULD answer a retry with the result of the completed operation. The fix for #326 makes this work for all tables with a `JSON` column. The fix for #327 applies only to new tables. In three cases the store still cannot save the response, and retries get a `409` until the TTL ends:

- An existing MySQL table and a response over 64 KB.
- An existing MySQL table that does not use `utf8mb4`, and a response with characters that its character set does not have, for example an emoji in a `latin1` table.
- A new MySQL table and a response over 16,777,215 bytes, the limit of `MEDIUMTEXT`.

The first two deviations stay for the same reason as the one for the key. The third stays because such large responses are rare.

**Out of scope**

- A wider `key` column for scoped keys ([#277](https://github.com/idempot-dev/idempot-js/pull/277)).
- Other faults of the Bun SQL store ([#322](https://github.com/idempot-dev/idempot-js/issues/322), [#323](https://github.com/idempot-dev/idempot-js/issues/323), [#324](https://github.com/idempot-dev/idempot-js/issues/324)).
- The setup of the SQLite store, and other changes to the setup of the PostgreSQL store.

## Capabilities

### New Capabilities

- `sql-store-schema`: How the MySQL store and the Bun SQL store prepare their table on a database server, what they do if the setup fails or stalls, which data a new MySQL table holds without loss, and which existing column types of MySQL the stores can read.

### Modified Capabilities

None.

## Impact

- **Code:** `packages/stores/mysql/node-mysql.js`, `packages/stores/bun-sql/index.js` and `packages/stores/postgres/index.js`, with their tests.
- **Test setup:** `tests/integration/shared/mysql-helpers.js` creates the MySQL table, which hides the missing setup. The integration tests must let the store create its table. The helper stays only for tests of tables from earlier versions.
- **Benchmarks:** `bench/e2e.express-mysql.js`, `bench/e2e.fastify-mysql.js` and `bench/e2e.hono-mysql.js` create their own copy of the old table. They must use the table that the store creates. They also use the fixed port 3306, so they must read `MYSQL_PORT` to run against the test container.
- **Documentation:** the guide and the package README of both stores.
- **Behavior on upgrade:** the MySQL store sends setup queries that it did not send before, also through a pool that the application supplies. If the table is missing, the database user needs the `CREATE` privilege. On MySQL, the Bun SQL store no longer adds missing indexes to a table that exists.
- **Pools:** the shorter connect limit applies to the pools that the stores create. A pool that the application supplies to the MySQL store must have `getConnection()`, as `mysql2` pools do. A single connection no longer works. The type of the option already requires a `mysql2` pool, so this is released as a fix and not as a breaking change.
- **Connections:** the setup closes its connection. The Bun SQL store opens it in addition to those of its pool.
- **Release notes:** they come from the commit messages, so the subjects name the new connect limits and `getConnection()`.
- **API and dependencies:** no change to the store interface or the dependencies. The type of the Bun SQL options gets `connectionTimeout`, which Bun already accepts.
- **Open pull requests:** #277 changes the same MySQL column definitions and guides, so it needs a rebase after this change. Its `CREATE TABLE` and `ALTER TABLE` statements must also include the new collation. Without it, `MODIFY` resets the column to the default of the table, and keys lose their case sensitivity again ([MySQL manual](https://dev.mysql.com/doc/refman/8.4/en/alter-table.html)).
