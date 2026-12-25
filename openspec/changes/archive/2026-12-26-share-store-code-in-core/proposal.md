# Proposal

## Why

The SQL stores each have their own copy of the same code: the mapping of a row to a record, the statements that create the table, and the error codes of the databases. The copies differ now. For example, the fix for a `JSON` column of headers was necessary in three stores, in three commits (2e26277, 60b6bf6 and 06f04bc). A PostgreSQL table has a `CHECK` constraint on `status` only if the PostgreSQL store created it.

## What Changes

- Add one internal module to `@idempot/core`, with the subpath `@idempot/core/sql-store`. It contains:
  - the mapping of a row to a record, and the selection of the records from the rows of a lookup
  - the table and the index check for MySQL
  - the table and the index names for PostgreSQL
  - the table for SQLite
  - the check for a duplicate key, and the codes of lock errors
- Change the SQLite, MySQL, PostgreSQL and Bun SQL stores to use the module, and delete their copies.
- If the Bun SQL store creates a PostgreSQL table, the table accepts only the status values `processing` and `complete`. The PostgreSQL store already does this. Existing tables do not change.
- Before the move, add tests for the parts of the current behavior that no test pins.

The shared code also removes three small differences:

- **SQLite:** a record with a status code but without headers has empty headers, as in the other stores. Now the headers are `null`.
- **SQLite and PostgreSQL:** the stores also recognize a duplicate key from the message of the error, as the other two stores do. Now an error without the usual code reaches the caller unchanged. In SQLite, this includes a `UNIQUE` constraint that the user added to another column.
- **MySQL:** `expiresAt` is always a number. Now it is a string if the pool of the application returns large numbers as strings. The index check also accepts the position of a column as text.

The store interface, the options and the public exports do not change.

Not in scope:

- The statements for lookup, claim and completion, and the purge limit of 10 rows.
- The setup flow of the PostgreSQL store. Commit c6c77b2 gives the reason why it does not use `StoreSetup`.
- The merge of the pool options, the default path of SQLite and the file names of the stores.
- The fields that `toLoggable` copies (#420).

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `sql-store-schema`: adds the status constraint of a new PostgreSQL table, and the support for a `JSON` or `JSONB` column of headers on PostgreSQL. Both apply to the PostgreSQL store and to the Bun SQL store.

## Impact

- **Core:** a new `packages/core/src/sql-store.js` with unit tests, and a new entry in the export map of `packages/core/package.json`.
- **Stores:** `packages/stores/{sqlite,mysql,postgres,bun-sql}/index.js` (`node-mysql.js` for MySQL). The Redis store does not change.
- **Tests:** the tests of the four stores and the Bun tests. The tests that call `parseRecord` move to core.
- **Type checks:** the new subpath in `tsconfig.source.json` and `tsconfig.lint.json`.
- **Documentation:** `ARCHITECTURE.md`, `docs/reference/core.md`, `docs/testing.md` and `packages/core/README.md`.
- **Releases:** a minor release of `@idempot/core`, and a patch release of the packages that depend on it. No package has a breaking change.
- **Spec compliance:** the change does not affect the responses in `SPEC.md`, and it adds no deviation.
