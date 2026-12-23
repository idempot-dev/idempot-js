# Design

## Context

See [the proposal](proposal.md) for the motivation and [the spec](specs/sql-store-schema/spec.md) for the requirements.

- The MySQL store has no setup. Each operation calls `pool.query()`, and the pool can belong to the application.
- The Bun SQL store runs `ensureSchema()` at the start of each operation. Parallel first operations each run it, and it has no time limit.
- The PostgreSQL store has its own setup in `packages/stores/postgres/index.js`. This change modifies it in one point: the retry in decision 3.

The results below come from MySQL 8.4.8, PostgreSQL 16, `mysql2` 3.27.0 and Bun 1.3.9, tested on 2026-12-23. The tests of connections that stall during the handshake used a fake server.

## Goals / Non-Goals

**Goals:**

- Use the same setup flow in both stores.
- Leave no stalled connection in the pool of the application.

**Non-Goals:**

- A migration tool, or a check of the column types in an existing table.
- Another change to the setup of the PostgreSQL store than the retry in decision 3.

## Decisions

### 1. The first operation starts the setup, and all operations share it

The store keeps one promise for the setup. Each operation awaits it before it reads the clock. If the setup fails, the store clears the promise, so that the next operation starts a new setup.

The store logs a failed setup if its cause differs from the last cause that it logged. The cause is the `code` together with the message, because one code can have several causes, and some connection errors have an empty message. A database that starts slowly thus gives one log entry, and a missing privilege that shows later still gets its own.

The shared promise is for PostgreSQL and MySQL. With SQLite, the Bun SQL store still creates its table in the constructor.

The setup does not start in the constructor. The Bun SQL store has a `lazy` option that promises no connection before the first query. In the MySQL store, an open connection keeps the process running, also if the application never uses the store.

Alternative: start in the constructor, as the PostgreSQL store does. The first request is then faster, the log shows a problem at startup, and the circuit breaker of the middleware is less likely to open (see the risks). The disadvantages above outweigh that. An application gets the same result if it runs one `lookup()` before it accepts requests, and the guides recommend this.

### 2. The setup uses its own connection and always closes it

The setup has a limit of 5 seconds, which includes the wait for the connection. It never returns its connection to the pool, for two reasons: a stalled query keeps the connection busy, and decision 3 changes a setting of the session.

|                  | `mysql2`               | Bun                                                                       |
| ---------------- | ---------------------- | ------------------------------------------------------------------------- |
| Get a connection | `pool.getConnection()` | `reserve()` on a second `SQL` instance with the same options and `max: 1` |
| End, also at 5 s | `connection.destroy()` | `reserved.close({ timeout: 0 })`, then `close()` on the second instance   |

In `mysql2`, `destroy()` only starts to close the socket and waits for the server to do the same. The store thus also destroys the socket. Without this, each setup on a frozen server left an open socket, and the process did not end after `close()`. In Bun, the process ended in the same test, but `close()` on the second instance stayed pending, so the store does not wait for it.

If the connection arrives after the limit, the MySQL store returns it to the pool, because no statement ran on it. The Bun SQL store closes it. If the attempt fails after the limit, the store ignores the error, so that it does not end the process.

A timer alone is not sufficient. The `timeout` option of `mysql2` rejects the query, but the pool gets the connection back only when the server replies. In Bun, `query.cancel()` did not stop a running query. The query promise of `mysql2` stays pending after `destroy()`, so the setup races the work against the timer and does not wait for that promise.

**Closing the store.** `close()` first makes the waiting operations fail, stops the timer and closes the setup connection. Only then does it close the pool. After `close()`, the store logs nothing. The order is necessary: if `pool.end()` of `mysql2` ran before `destroy()`, it never resolved. In Bun, `close()` of a pool with a stalled query did not resolve in any order, also after `reserved.close()`. With the second instance, `close()` of the main pool resolved immediately, and the process ended.

If `mysql2` still waits for the handshake, `pool.end()` settles only when the connect limit ends. In a test it then rejected with `ETIMEDOUT`.

**Connect limit.** A connection attempt that stalls gives the store nothing to close, and it keeps its place in the pool. In a test, all connections of a default Bun pool stalled, and the store worked again only after 30 seconds. The pools that the stores create thus get a default connect limit of 4 seconds, below the limit of the setup:

| Driver   | Option              | Default of the driver | New default |
| -------- | ------------------- | --------------------- | ----------- |
| `mysql2` | `connectTimeout`    | 10,000 ms             | 4,000 ms    |
| Bun      | `connectionTimeout` | 30 s                  | 4 s         |

A value from the application has priority. The MySQL store also accepts it in the connection string. Bun ignores it there, but accepts four names for the option: `connectionTimeout`, `connection_timeout`, `connectTimeout` and `connect_timeout`. The store cannot set the option on a pool that the application supplies, so the guide of the MySQL store tells users to set it.

Because the store closes the connection, a setup cannot succeed after the limit. If the server still completes the `CREATE TABLE`, the next setup finds the table.

### 3. On MySQL, `SHOW INDEX` finds the table and its indexes

One statement answers both questions. If the table does not exist, it fails with error 1146, and the store creates the table. Both stores compare `errno`, because Bun does not give the code `ER_NO_SUCH_TABLE`. A user with only data privileges gets the indexes for an existing table, and error 1146 for a missing one. An index counts for a column if the column has `Seq_in_index` 1.

The first statement of the setup is `SET SESSION lock_wait_timeout = 1`. `SHOW INDEX` did not wait behind `LOCK TABLES ... WRITE` or a waiting `ALTER TABLE`, but it waited while another connection created the table. Without the limit, such statements stay on the server after the store closed the connection. Under `FLUSH TABLES WITH READ LOCK`, three closed connections left three `CREATE TABLE` statements that still waited.

With the limit, a blocked statement fails after 1 second with error 1205. Usually another instance creates the table at that time, so the setup starts again with `SHOW INDEX`, until its own limit of 5 seconds ends. The log then gives error 1205 as the cause. After any other error, the setup fails immediately.

Alternative: query `information_schema` on MySQL, as the Bun SQL store does now. That compares the table name as a string, so it depends on the case rules of the server. `SHOW INDEX` resolves the name in the same way as the queries of the store.

On PostgreSQL, the Bun SQL store keeps its current queries, and the second look for the table after a failed `CREATE TABLE`. The `CREATE TABLE` gets the prefix `SET LOCAL lock_timeout = '100ms'`, which `CREATE INDEX` already has. Without it, three closed connections left three sessions that still waited. With it, the statement failed after 117 ms, and the setting did not stay on the connection.

That limit is too short for an instance that waits while another one creates the table. In a test in which the other transaction took 300 ms, all waiting operations failed with error `55P03`, in the Bun SQL store and in the PostgreSQL store. Both stores thus try again after this error: the Bun SQL store until the setup limit ends, and the PostgreSQL store for 4 seconds, so that its log still names the lock. In the PostgreSQL store, each attempt waits for 1 second, because `pg.Pool` closes a client whose query fails. With 100 ms, one blocked setup opened 31 connections. The Bun SQL store does all attempts on its setup connection, so it keeps 100 ms.

This applies only to the table. Each attempt to create an index blocks writes while it waits, so the stores try that only once.

### 4. One `CREATE TABLE` statement contains the indexes

```sql
CREATE TABLE IF NOT EXISTS `idempotency_records` (
  `key` VARCHAR(255) COLLATE utf8mb4_bin PRIMARY KEY,
  fingerprint VARCHAR(255) NOT NULL,
  status VARCHAR(50) NOT NULL,
  response_status INT,
  response_headers TEXT,
  response_body MEDIUMTEXT,
  expires_at BIGINT NOT NULL,
  INDEX idx_fingerprint (fingerprint),
  INDEX idx_expires_at (expires_at)
) DEFAULT CHARSET = utf8mb4
```

The table never exists without its indexes, so an interrupted setup leaves no partial result. In 10 rounds, 12 connections ran the statement at the same time without an error.

The store does not add an index to a table that exists. In a test, a `CREATE INDEX` waited behind an open write transaction, and a `SELECT` from another connection waited behind the `CREATE INDEX`. The default `lock_wait_timeout` of MySQL is one year.

### 5. `key` uses `utf8mb4_bin`

Both candidates make keys case-sensitive. They differ in two points:

|                 | `utf8mb4_bin`               | `utf8mb4_0900_bin`                                                                          |
| --------------- | --------------------------- | ------------------------------------------------------------------------------------------- |
| Available       | all versions with `utf8mb4` | [MySQL 8.0.17 and later](https://dev.mysql.com/doc/refman/8.0/en/charset-unicode-sets.html) |
| Trailing spaces | ignored in a comparison     | compared                                                                                    |

The middlewares use the value of the HTTP header as the key. HTTP does not include trailing whitespace in a field value ([RFC 9110, section 5.5](https://www.rfc-editor.org/rfc/rfc9110#section-5.5)), so such keys do not occur there. Only code that calls the store directly can send them. The wider support is thus more useful.

Both drivers return the column as a string, not as binary data.

### 6. On PostgreSQL, the Bun SQL store creates the indexes after the setup

The shared promise resolves when the table exists. Then one background task for each store instance creates the missing indexes. Each index gets its own connection, as in decision 2, and its own limit of 5 seconds. `lock_timeout` stays at 100 ms.

If a creation fails, the task looks for the indexes again, with another connection and limit. It logs the names of the missing indexes together with the last error. If this second look fails too, it logs only the error. The task catches all errors, so that a lost connection does not end the process. `close()` closes its connection too, and the task then logs nothing.

### 7. Each store has its own copy of the setup flow

The flow is one short method in each store. A helper in `@idempot/core` would become part of its public API, and the PostgreSQL store could not use it without a change to code that this release already contains.

### 8. `parseRecord()` parses headers only if they are a string

Both drivers return a `JSON` column as an object and a `TEXT` column as a string. Both stores use an object as it is.

## Risks / Trade-offs

- **The first request does the setup.** → The setup needs two short statements on a new database and one on an existing database. If it takes longer than the store timeout of the middleware (500 ms by default), the waiting requests get a `503`. If 10 or more requests wait, the circuit breaker opens, and all requests get a `503` for 30 seconds. The guides recommend one `lookup()` before the application accepts requests.
- **The log appears only after the first operation.** → The guides say so.
- **The shorter connect limit can reject a slow connection that succeeds today.** → The commit subject names the new default, and the release notes contain it. The application can set its own value.
- **The setup opens a connection and closes it again.** → This occurs once for each store instance. In the Bun SQL store, the connection is in addition to those of the pool, so a server with a strict connection limit can refuse it. The store then logs the error.
- **An index build on PostgreSQL that takes longer than 5 seconds loses its connection.** → The server can still complete the build. The log can then name an index that appears later. The guide tells administrators to create indexes on large tables with `CREATE INDEX CONCURRENTLY`.
- **The application supplies a single connection or a pool of another driver.** → This works today if the object has a `query()` method that returns a promise. After this change, it also needs `getConnection()`. The type of the `pool` option already requires a `mysql2` pool. The change is thus a fix and not a breaking change, but the commit subject names the method, so that the release notes contain it. The fake pools in the tests need the method.
- **Other versions of Bun can handle `reserve()` and `close()` differently.** → The Bun tests cover a stalled setup, so CI finds a difference.
- **Old servers with the `COMPACT` row format can refuse the indexes, because `VARCHAR(255)` in `utf8mb4` needs 1,020 bytes.** → The setup fails with the error of the server, and the store logs it. This was not tested.

## Migration Plan

New databases need no action. The stores do not change existing tables, so an upgrade and a rollback are both safe without a migration.

The guides give this statement for existing tables. On a table with the documented column types of the earlier version, it kept the data, the primary key and the indexes:

```sql
ALTER TABLE idempotency_records
  MODIFY `key` VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
  MODIFY response_headers TEXT CHARACTER SET utf8mb4,
  MODIFY response_body MEDIUMTEXT CHARACTER SET utf8mb4;
```

The guides must warn that the statement can block the table while it runs. They must also give the `CREATE INDEX` statements for a missing index. If two keys differ only in trailing spaces, the statement fails with `ER_DUP_ENTRY` and changes nothing. Keys from HTTP headers cannot cause this.

#277 changes `key` to `VARCHAR(512)`. Its `CREATE TABLE` and `ALTER TABLE` statements must repeat the collation.
