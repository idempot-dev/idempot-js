# Design

## Context

See `proposal.md` for the motivation. These facts limit the design:

- The Bun SQL store runs only in Bun, and the other three run in Node.js. Thus the shared code must not import a database driver.
- `mysql2` returns `[rows, fields]` from a query. `Bun.SQL` returns the rows.
- The drivers put the code of an error in different fields. For a duplicate key on MySQL, `mysql2` sets `code` to `ER_DUP_ENTRY`, and Bun sets `errno` to 1062. For PostgreSQL, `pg` sets `code`, and Bun sets `errno`.
- On PostgreSQL, Bun 1.5.0 saves the headers in a `JSON` column as a JSON string, not as an object. A driver thus returns a string or an object from such a column.
- The PostgreSQL store uses a schema name and creates the table in a `DO` block. The Bun SQL store uses the first schema of the search path.
- The coverage gate does not include the Bun tests. They run with `pnpm test:bun`.
- Each published store depends on one exact version of core. A `refactor` commit does not cause a release (`release.config.cjs`).

## Goals / Non-Goals

**Goals:**

- The definition of a table for one database is in one place.
- A change to the mapping of a row is one edit.
- A store contains only the code that depends on its driver, and its statements.

**Non-Goals:**

- One set of statements for all databases. The dialects and the number of round trips are different on purpose.
- A base class for the SQL stores.
- A public interface for custom stores.

## Decisions

### 1. One internal module with functions

`packages/core/src/sql-store.js` has these exports:

| Export                                              | Used by                    |
| --------------------------------------------------- | -------------------------- |
| `toRecord(row)`                                     | SQLite, Bun SQL            |
| `selectRecords(rows, key, fingerprint)`             | MySQL, PostgreSQL          |
| `prepareMysqlTable(query, { tableName, isClosed })` | MySQL, Bun SQL             |
| `createPostgresTableSql(table)`                     | PostgreSQL, Bun SQL        |
| `missingPostgresIndexes(names)`                     | PostgreSQL, Bun SQL        |
| `SQLITE_SCHEMA`                                     | SQLite, Bun SQL            |
| `isDuplicateKeyError(error)`                        | all four                   |
| `MYSQL_LOCK_ERRORS`, `POSTGRES_LOCK_NOT_AVAILABLE`  | MySQL, PostgreSQL, Bun SQL |

The subpath `@idempot/core/sql-store` is internal, as `@idempot/core/store-setup` is. The exact dependency version makes this safe.

Alternatives:

- **Add the code to `store-setup.js`.** That module runs the setup and knows no SQL. The SQLite store does not use it.
- **A base class with the operations.** The stores differ in their round trips, prepared statements and synchronous calls, so the class needs an option for each store.
- **Keep the copies and compare them in a test.** The test finds a difference, but each change still needs an edit in each store.

### 2. One mapping accepts the values of all drivers

`toRecord` returns `null` without a row. It parses the headers only if they are a string, uses `{}` if there are none, and converts `expires_at` to a number. `selectRecords` calls it for the rows of a lookup that matches the key or the fingerprint in one statement.

The method `parseRecord` of the stores goes away. It has the tag `@private`, so it is not part of the interface.

### 3. The MySQL function gets a query function

`query` takes a statement and returns a promise of the rows. The MySQL store passes `async (sql) => (await connection.query(sql))[0]`, and the Bun SQL store passes `(sql) => connection.unsafe(sql)`.

The function sets the lock limit of the session, reads the indexes, creates a missing table and logs the missing indexes. `isClosed` prevents a log after `close()`. The MySQL store now sets the lock limit one time for each connection. With the shared function, it sets the limit again for each attempt on that connection, as the Bun SQL store does. The value is the same, so the result does not change, but a blocked setup sends more statements. A test of the MySQL store counts all statements, so task group 1 changes it to count only the attempts.

The function converts `Seq_in_index` to a number before it compares it, as the Bun SQL store does now.

### 4. PostgreSQL shares the table, not the setup

`createPostgresTableSql` takes the name of the table, already quoted, and returns the `CREATE TABLE IF NOT EXISTS` statement. Each store puts it into its own command with its own lock limit. `missingPostgresIndexes` takes the names of the existing indexes and returns the name and the column of each missing index.

The table has the `CHECK` constraint on `status`. The maintainer decided on 2026-12-25 to add it to the Bun SQL store, and not to remove it from the PostgreSQL store. The two SQLite tables already have it.

A MySQL table does not get the constraint. That is a separate decision, because it changes both stores that use MySQL.

### 5. One check for a duplicate key

`isDuplicateKeyError` looks for the codes of all databases in `code` and `errno`, and then for the three known messages. The codes of the databases do not overlap, so the function does not need the name of the database.

The messages are necessary because a driver can give no code. A test of the MySQL store pins this case. The rules for a store say that a claim of a taken key must reject with `IdempotencyKeyExistsError`, so the wider check agrees with them.

One result is different: a SQLite table that the user created with `UNIQUE` in place of `PRIMARY KEY` gives another code. The SQLite store now reports a conflict for it, and before it reported a failure of the store. The same applies to a user table with `UNIQUE` on another column, for example `fingerprint`: the store then reports a conflict although the key is free. The Bun SQL store already does this.

Alternative: only export the codes, and keep a check in each store. Then the messages stay in two stores.

### 6. The decision goes into `ARCHITECTURE.md`

A new part of "Key Design Decisions" gives the rule: the definition of a table and the mapping of a row are in core, and the statements of the operations are in the store. `StoreSetup` (bc457da) already moved the setup flow of the MySQL and Bun SQL stores into core, and replaced decision 7 of the change `mysql-schema-setup` for them. This change uses the same approach for the tables and the mapping.

## Risks / Trade-offs

- [The move changes a behavior that no test pins] → Task group 1 pins the behavior first. A later commit changes an expected value only for a difference that `proposal.md` names.
- [A store release imports a subpath that the published core does not have] → The commit that adds the subpath has the type `feat(core)`. Its pull request merges, and the release is on npm, before a store pull request merges.
- [An error in core affects four stores] → The module has unit tests, and the shared suite runs against each store.
- [A later status value needs a change of the constraint on existing tables] → This is already so for tables of the PostgreSQL store and for SQLite. The open work on claims (#263) must consider it.
- [Conflicts with the work on #420] → That work changes `to-loggable.js`. This change does not.

## Migration Plan

The proposed work is a stack of four draft pull requests. The maintainer must approve the stack before the first one.

1. **Tests:** pin the current behavior (task group 1).
2. **Core:** the module, the subpath, the documentation and these planning artifacts (task group 2).
3. **SQLite, MySQL and PostgreSQL** (task group 3).
4. **Bun SQL** with the constraint (task group 4).

Pull requests 3 and 4 merge after the release of core from pull request 2 is on npm.

The store commits have the type `refactor`, except those that change a behavior in `proposal.md`. Those have the type `fix`, so that the release notes contain them.

Each store has its own commits, so a revert of one store does not affect the others. The stores do not change existing tables, so an upgrade and a rollback need no migration.
