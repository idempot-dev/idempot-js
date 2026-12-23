# Proposal

## Why

The Bun SQL store looks for `postgres`, `mysql` and `mariadb` in the full connection string, not only in the scheme ([#323](https://github.com/idempot-dev/idempot-js/issues/323)). A database, host or file name can thus select the wrong type, or two types at the same time. The store then sends SQL that the database does not accept, and each operation fails.

## What Changes

- Detect the type only from the scheme at the start of the connection string:

  | Scheme                                | Type       |
  | ------------------------------------- | ---------- |
  | `postgres://`, `postgresql://`        | PostgreSQL |
  | `mysql://`, `mysql2://`, `mariadb://` | MySQL      |
  | Another scheme, or no scheme          | SQLite     |

- Require `://` after the scheme. This is stricter than the proposal in #323, because Bun opens `mysql:3306/app` as PostgreSQL.
- Select exactly one type for each connection string.
- Log a warning if a SQLite path looks like a server address, for example `user:pass@host`. The warning does not contain the string, because it can hold a password.
- Accept a SQLite path without a `.db`, `.sqlite` or `.sqlite3` extension, for example `./data/idempotency`.
- Accept a SQLite path that contains the name of another database, for example `./postgres-cache.db`.
- Correct the same detection in `examples/bun-sql-app.js`, which prints the type at startup.
- Document the schemes in the guide and in the package README.

**Connection strings that stop working**

The documentation gives a scheme with `://` for each PostgreSQL and MySQL connection. But the store also accepts other forms today, if the name of the database type occurs in the string and Bun selects the same type. After this change, the store treats these forms as SQLite paths:

- PostgreSQL without a scheme: `user:pass@postgres:5432/app` or `postgres:5432`
- PostgreSQL without slashes: `postgres:pass@host/app`
- PostgreSQL with another scheme: `http://user:pass@postgres:5432/app`
- MySQL with the undocumented Bun option `adapter: "mysql"`: `user:pass@mysql:3306/app`, `mysql:3306/app` or `unix:///var/run/mysqld/mysqld.sock`

If the string contains a `/`, the constructor usually fails with `unable to open database file`. If it does not, for example `user:pass@postgres:5432`, SQLite creates a local file with that name. The name then contains the password, and instances on different hosts do not share records. The new warning shows this case only if the string contains `@`. For example, `postgres:5432` creates a local file without a warning.

To correct such a string, start it with `postgres://` or `mysql://`.

**Compliance with the IETF draft**

This change does not affect a requirement of `SPEC.md`. The draft does not define how a server stores keys.

**Out of scope**

- Other faults of the Bun SQL store ([#322](https://github.com/idempot-dev/idempot-js/issues/322), [#324](https://github.com/idempot-dev/idempot-js/issues/324)).
- The conversion of a SQLite connection string to a file path. For example, the store does not remove `file:` without slashes, or a query string.

## Capabilities

### New Capabilities

- `bun-sql-connection`: How the Bun SQL store interprets its connection string, and which database type it selects.

### Modified Capabilities

None. `sql-store-schema` defines the setup after the store selected the type, and its requirements do not change.

## Impact

- **Code:** `packages/stores/bun-sql/index.js` and `examples/bun-sql-app.js`.
- **Tests:** `tests/runtime/bun/bun-sql.test.js` and `tests/runtime/bun/bun-sql-integration.test.js`. No existing test pins the detection.
- **Documentation:** `docs/stores/bun-sql.md` and `packages/stores/bun-sql/README.md`.
- **API and dependencies:** no change to the signatures, the public fields or the dependencies.
- **Release:** a fix. The connection strings that stop working are not documented. The generated release notes contain only the subjects of the commits, so a maintainer must add the upgrade note to the GitHub release.
