# bun-sql-connection Specification

## Purpose

Defines how the Bun SQL store interprets its connection string, so that the names of databases, hosts and files never influence which database type the store uses.

## Requirements

### Requirement: The scheme selects the database type

The Bun SQL store SHALL select PostgreSQL if the connection string starts with `postgres://` or `postgresql://`, and MySQL if it starts with `mysql://`, `mysql2://` or `mariadb://`. It SHALL ignore the case of the scheme and whitespace before it. It SHALL NOT use another part of the connection string to select the type.

#### Scenario: PostgreSQL schemes

- **WHEN** an application creates a store with `postgres://u:p@h/app` or `postgresql://u:p@h/app`
- **THEN** the store uses PostgreSQL

#### Scenario: MySQL schemes

- **WHEN** an application creates a store with `mysql://u:p@h/app`, `mysql2://u:p@h/app` or `mariadb://u:p@h/app`
- **THEN** the store uses MySQL

#### Scenario: MySQL database with a PostgreSQL name

- **GIVEN** a MySQL database with the name `postgres_app`
- **WHEN** an application claims a key, completes it and looks it up with the connection string `mysql://u:p@h/postgres_app`
- **THEN** each operation succeeds
- **AND** the lookup returns the saved response

#### Scenario: PostgreSQL database with a MySQL name

- **GIVEN** a PostgreSQL database with the name `mysql_import`
- **WHEN** an application claims a key, completes it and looks it up with the connection string `postgres://u:p@h/mysql_import`
- **THEN** each operation succeeds
- **AND** the lookup returns the saved response

#### Scenario: Scheme in upper case or after whitespace

- **WHEN** an application creates a store with `MYSQL://u:p@h/app` or with a space before `mysql://u:p@h/app`
- **THEN** the store uses MySQL

### Requirement: Other connection strings select SQLite

If a connection string does not start with one of the PostgreSQL or MySQL schemes and `://`, or if there is no connection string, the Bun SQL store SHALL use SQLite.

#### Scenario: File name that contains the name of another database

- **WHEN** an application creates a store with `./postgres-cache.db` or `sqlite://mysql-cache.db`
- **THEN** the store uses SQLite and saves its records in that file

#### Scenario: File name without a known extension

- **WHEN** an application creates a store with `./idempotency-cache`
- **THEN** the store uses SQLite and saves its records in that file

#### Scenario: No connection string

- **WHEN** an application creates a store without a connection string
- **THEN** the store uses SQLite with the default file

#### Scenario: Scheme name without slashes

- **GIVEN** no directory with the name `mysql:3306` exists
- **WHEN** an application creates a store with `mysql:3306/app`
- **THEN** the store does not connect to a database server
- **AND** the creation of the store fails, because SQLite cannot open the file

#### Scenario: Server address without a scheme

- **GIVEN** no directory with the name `user:pass@postgres:5432` exists
- **WHEN** an application creates a store with `user:pass@postgres:5432/app`
- **THEN** the store does not connect to a database server
- **AND** the creation of the store fails, because SQLite cannot open the file

### Requirement: A SQLite path that looks like a server address causes a warning

If the store uses SQLite and the connection string has an `@` before its first `/`, the store SHALL log a warning before it opens the file. The warning SHALL say that a server address needs a scheme, and SHALL NOT contain the connection string. A connection string with the scheme `sqlite:` or `file:` SHALL NOT cause this warning.

#### Scenario: Address without a slash

- **WHEN** an application creates a store with `user:secret@postgres:5432`
- **THEN** the store uses SQLite and logs the warning
- **AND** the log does not contain `secret`

#### Scenario: Address with a database name

- **WHEN** an application creates a store with `user:secret@postgres:5432/app`
- **THEN** the store logs the warning before the creation fails

#### Scenario: File path with an at sign

- **WHEN** an application creates a store with `./user@example.db` or `sqlite://user@example.db`
- **THEN** the store logs no warning
