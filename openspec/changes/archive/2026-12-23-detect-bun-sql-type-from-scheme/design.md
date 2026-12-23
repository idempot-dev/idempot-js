# Design

## Context

See [the proposal](proposal.md) for the motivation and [the spec](specs/bun-sql-connection/spec.md) for the requirements.

In `packages/stores/bun-sql/index.js`, three methods detect the type: `isSqliteConnection()`, `isMySqlConnection()` and `isPostgresConnection()`. The constructor saves their results in the public fields `isSqlite`, `isMySQL` and `isPostgres`. If `isSqlite` is true, the store opens the file with `bun:sqlite`. If not, it gives the string to `SQL` of Bun, which detects the type again with its own rules.

The results below come from Bun 1.4.2, tested on 2026-12-23. The SQL was recorded with test doubles, not with real servers.

| Connection string               | SQLite | MySQL | PostgreSQL | Adapter of Bun |
| ------------------------------- | ------ | ----- | ---------- | -------------- |
| `mysql://u:p@h/postgres_app`    | no     | yes   | yes        | MySQL          |
| `postgres://u:p@h/mysql_import` | no     | yes   | yes        | PostgreSQL     |
| `./postgres-cache.db`           | no     | no    | yes        | PostgreSQL     |
| `sqlite://postgres.db`          | no     | no    | yes        | SQLite         |
| `./data/idem`                   | no     | no    | no         | PostgreSQL     |
| `u:p@postgres:5432/app`         | no     | no    | yes        | PostgreSQL     |
| `u:p@h:5432/app`                | no     | no    | no         | PostgreSQL     |

If MySQL and PostgreSQL both match, the store sends the MySQL setup (`SHOW INDEX`), then the PostgreSQL `DELETE` with `$1`, then the MySQL `SELECT`.

## Goals / Non-Goals

**Goals:**

- Make the three results exclusive by construction.

**Non-Goals:**

- A parser for connection strings.
- A change to `normalizeSqlitePath()`.

## Decisions

### 1. Match the scheme with one anchored expression for each server type

`isPostgresConnection()` matches `/^\s*postgres(ql)?:\/\//i`, and `isMySqlConnection()` matches `/^\s*(mysql2?|mariadb):\/\//i`. `isSqliteConnection()` returns true if neither of them matches. One string cannot match both expressions, so each string has exactly one type.

The expressions require `://`. Bun opens `mysql:3306/app` and `mysql:root@db/app` as PostgreSQL, so a match on `mysql:` alone keeps the mismatch that this change removes. For `postgres:` alone, Bun selects PostgreSQL, but one rule for all schemes is easier to document.

The expressions allow whitespace before the scheme, because such a string works today: Bun ignores the whitespace.

The three methods and the three fields stay, because they are in the published type definitions.

Alternatives:

- `new URL(connectionString).protocol`: it throws for a file path, so each call needs a `catch`. It also reads `C:\data\app.db` as a URL with the scheme `c:`.
- Read `options.adapter` from the `SQL` instance of Bun: Bun treats `./data/idem` as a PostgreSQL host, so file paths without a scheme still fail.

### 2. Treat all other strings as SQLite, also those with an unknown scheme

This is the rule that #323 proposes, except that a scheme needs `://` (decision 1). It is easy to document, and a file name needs no extension.

The alternative is an error for each string that has an unknown scheme or looks like a server address. This gives a better message, but the store must then guess again what a string means. For example, `user:pass@h` is also a valid file name.

### 3. Log a warning for a path that looks like a server address

In the SQLite branch of the constructor, the store tests the string with `/^(?!\s*(sqlite|file):)[^/]*@/i` before it opens the file. On a match, it calls `console.error`, as it does for its other messages. The message does not contain the string.

The test looks only at the part before the first `/`, so that a path such as `/home/me@example/app.db` causes no warning. It does not find an address without `@`, such as `postgres:5432`, because that is also a usual form of a file name.

### 4. Use the fields of the store in the example application

`examples/bun-sql-app.js` has its own copy of the detection for a log message. It reads `store.isPostgres` and `store.isMySQL` instead, so that it cannot differ from the store.

## Risks / Trade-offs

- [The connection strings that the proposal lists stop working] → Name them in the guide, in the commit message and in the notes of the GitHub release. In the usual form with a `/`, the constructor fails at startup, because the directory does not exist.
- [A string without a scheme and without a `/`, for example `user:pass@postgres:5432`, creates a local file with that name] → The store logs the warning of decision 3. Without `@`, only the guide helps. The store then works, but instances on different hosts do not share records.
- [For an unknown scheme such as `redis://`, the message is less clear] → Bun reports `Unsupported protocol: redis` today. After the change, SQLite reports `unable to open database file`. The guide lists the supported schemes.
- [An application sets the undocumented Bun option `adapter` together with a string that has no MySQL or PostgreSQL scheme, for example `unix://`] → Bun accepts this, but the store then uses SQLite. Start the string with `mysql://` or `postgres://`.

## Migration Plan

No data migration is necessary. The strings that change from a server type to SQLite, and that name a file, did not work before. A rollback restores the old detection. Files that the store created in the meantime stay on the disk.
