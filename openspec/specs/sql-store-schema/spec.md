# sql-store-schema Specification

## Purpose

Defines how the MySQL store and the Bun SQL store prepare their table on a database server, and which data a MySQL table holds without loss. "The store" means the MySQL store, and the Bun SQL store with a PostgreSQL or MySQL connection, unless a requirement names one of them. SQLite connections are not in scope. The requirements that name the PostgreSQL store also cover it.

## Requirements

### Requirement: The store creates a missing table

If its table does not exist, the store SHALL create it. On MySQL, the new table SHALL have an index on `fingerprint` and an index on `expires_at` from the moment that it exists. On PostgreSQL, the indexes follow in the background. The MySQL store SHALL use the name in the `tableName` option.

#### Scenario: Empty database

- **GIVEN** a database without the table
- **WHEN** an application claims a key, completes it and looks it up
- **THEN** each operation succeeds
- **AND** the lookup returns the saved response

#### Scenario: Indexes of a new MySQL table

- **GIVEN** a MySQL database without the table
- **WHEN** the setup creates the table
- **THEN** the table has an index on `fingerprint` and an index on `expires_at`
- **AND** the store does not report a missing index

#### Scenario: Custom table name

- **GIVEN** a database without the table
- **WHEN** an application uses the MySQL store with a `tableName` option
- **THEN** the store creates a table with that name
- **AND** it does not create a table with the default name

#### Scenario: Instances start together

- **GIVEN** a database without the table
- **WHEN** several store instances run their first operation at the same time
- **THEN** no operation fails because another instance creates the table

#### Scenario: Another instance is slow to create the table

- **GIVEN** another connection needs 3 seconds to create the MySQL table
- **WHEN** a store instance runs its first operation during that time
- **THEN** the operation succeeds when the table exists

#### Scenario: Another transaction creates the PostgreSQL table

- **GIVEN** an open transaction that created the PostgreSQL table
- **WHEN** a store instance runs its first operation, and the transaction commits before the limit of the setup ends
- **THEN** the operation succeeds

### Requirement: The PostgreSQL store waits while another instance creates the table

If another transaction holds the lock for the new table, the PostgreSQL store SHALL try to create the table again, for at most 4 seconds. If the lock stays, the store SHALL log the lock timeout as the cause. After `close()`, it SHALL NOT log a failed setup.

#### Scenario: The other transaction commits

- **GIVEN** an open transaction that created the table
- **WHEN** a PostgreSQL store starts, and the transaction commits after 1 second
- **THEN** a waiting operation succeeds
- **AND** the store logs nothing

#### Scenario: The lock stays

- **GIVEN** an open transaction that created the table and does not end
- **WHEN** the setup of a PostgreSQL store fails
- **THEN** the store logs the lock timeout as the cause

### Requirement: The store uses an existing table without schema privileges

If its table exists, the store SHALL NOT send a statement that creates or alters the table. A database user with only `SELECT`, `INSERT`, `UPDATE` and `DELETE` on the table SHALL be able to use the store on MySQL. On PostgreSQL, the user also needs `USAGE` on the schema.

#### Scenario: User with only data privileges

- **GIVEN** the table and its indexes exist, and the user has only data privileges
- **WHEN** an application claims, completes and looks up a key
- **THEN** each operation succeeds

#### Scenario: Table from an earlier version

- **GIVEN** a MySQL table that has the column types of an earlier version
- **WHEN** a new store instance starts and runs its operations
- **THEN** the column definitions of the table do not change

#### Scenario: Missing table and missing privilege

- **GIVEN** the table does not exist, and the user cannot create tables
- **WHEN** an application runs an operation
- **THEN** the operation fails with the permission error of the database

### Requirement: Operations wait for the table

An operation SHALL wait until the table is ready. It SHALL NOT wait longer than 5 seconds for the setup, and it SHALL then fail with an error that names the setup. The TTL of a claim SHALL start after the wait.

#### Scenario: Operation during the setup

- **GIVEN** the setup of the table is in progress
- **WHEN** an application runs an operation
- **THEN** the operation continues when the table is ready

#### Scenario: The database does not reply

- **GIVEN** the database accepts the connection but does not reply to a setup query
- **WHEN** an application runs several operations
- **THEN** each operation fails after at most 5 seconds
- **AND** the error says that the setup did not finish

#### Scenario: Connection attempt fails after the limit

- **GIVEN** the database accepts the connection but does not start the protocol
- **WHEN** the connection attempt fails after the operations failed
- **THEN** the process continues

#### Scenario: Claim after a wait

- **GIVEN** a claim waits for the setup
- **WHEN** the setup succeeds and the store grants the claim
- **THEN** the record expires one full TTL after the end of the wait

### Requirement: The store recovers from a failed setup

The setup SHALL start with the first operation. A failed setup SHALL NOT end the process. A later operation SHALL run the setup again. The store SHALL log the cause of a failed setup, unless it is the same as the last cause that it logged.

#### Scenario: Database down

- **GIVEN** the database is down
- **WHEN** an application creates the store and runs an operation
- **THEN** the operation fails, and the process continues
- **AND** the store logs the cause

#### Scenario: Another cause after the first failure

- **GIVEN** the store logged that the database is down
- **WHEN** the database is available, and the next setup fails because the user cannot create the table
- **THEN** the store also logs the missing privilege

#### Scenario: Same cause again

- **GIVEN** the store logged that the database is down
- **WHEN** the next setup fails for the same reason
- **THEN** the store does not log it again

#### Scenario: Store closed during the setup

- **GIVEN** a setup is in progress
- **WHEN** the application closes the store
- **THEN** the operations that wait fail
- **AND** closing the store ends, also if the database does not reply
- **AND** the store logs no failed setup

#### Scenario: Database available again

- **GIVEN** a setup failed because the database was down
- **WHEN** the database is available and an application runs an operation
- **THEN** the store runs the setup again
- **AND** the operation succeeds

### Requirement: The setup leaves nothing behind

A setup that ends SHALL NOT keep a connection, also if it reaches the limit of 5 seconds. A setting that the setup changes SHALL NOT apply to the operations of the application. In a pool that the store creates, a connection attempt SHALL stop after 4 seconds, unless the application sets another limit.

#### Scenario: Pool with one connection

- **GIVEN** a pool with one connection, and a setup that got no reply for 5 seconds
- **WHEN** the database accepts new connections and an application runs an operation
- **THEN** the operation succeeds

#### Scenario: Connection attempts without a reply

- **GIVEN** a pool that the store creates, and a database that accepts connections but does not start the protocol
- **WHEN** the database works again after 5 seconds and an application continues to run operations
- **THEN** an operation succeeds within 10 seconds after the first operation

#### Scenario: Limit from the application

- **WHEN** an application sets its own connect limit in the options, or in the connection string of the MySQL store
- **THEN** the store uses that limit

#### Scenario: Lock limit of the application

- **GIVEN** a MySQL pool with one connection
- **WHEN** a setup succeeds or fails, and the application then uses the pool
- **THEN** `lock_wait_timeout` has the same value as without the store

#### Scenario: Blocked table creation

- **GIVEN** another connection blocks the creation of the table
- **WHEN** several setups fail one after the other
- **THEN** no statement of a failed setup still waits on the server 2 seconds later

### Requirement: Missing indexes on an existing MySQL table are reported

On MySQL, the store SHALL NOT create an index on a table that exists. It SHALL log each of the columns `fingerprint` and `expires_at` that is not the first column of an index. Operations SHALL continue without the index.

#### Scenario: Index is missing

- **GIVEN** a MySQL table without an index on `fingerprint`
- **WHEN** a store instance completes its setup
- **THEN** the store logs that the index on `fingerprint` is missing
- **AND** the table has the same indexes as before
- **AND** operations succeed

#### Scenario: Index has another name

- **GIVEN** a MySQL table whose indexes on `fingerprint` and `expires_at` have other names than the store gives
- **WHEN** a store instance completes its setup
- **THEN** the store does not report a missing index

### Requirement: The Bun SQL store creates missing PostgreSQL indexes in the background

On PostgreSQL, the Bun SQL store SHALL release the waiting operations before it creates the missing indexes `idx_fingerprint` and `idx_expires_at`. The wait of each creation for a table lock SHALL stop after 100 ms. While PostgreSQL builds an index, it blocks writes to the table, and each lookup is also a write.

#### Scenario: Index creation gets no reply

- **GIVEN** a PostgreSQL table without its indexes
- **WHEN** the database does not reply to the statement that creates an index, and no lock is held
- **THEN** the first operation succeeds

#### Scenario: Open write transaction

- **GIVEN** a PostgreSQL table without its indexes, and an open transaction that wrote to the table
- **WHEN** a store instance starts and runs an operation
- **THEN** the operation succeeds
- **AND** the store logs the names of the missing indexes

### Requirement: A failed index creation does not stop the store

If an index is still missing after the attempt to create it, the store SHALL log its name and the cause. If the store cannot find out which indexes exist, it SHALL log the cause. A failed attempt SHALL NOT end the process or make an operation fail. This requirement also applies to the PostgreSQL store.

#### Scenario: Connection lost during the index creation

- **GIVEN** the store creates a missing index in the background
- **WHEN** the connection to the database is lost
- **THEN** the process continues
- **AND** the store logs the cause
- **AND** a later operation succeeds when the database is available

#### Scenario: Store closed during the index creation

- **GIVEN** the store creates a missing index in the background
- **WHEN** the application closes the store
- **THEN** the store logs no failed index creation

### Requirement: A new MySQL table keeps keys and responses without loss

A MySQL table that the store creates SHALL treat keys that differ only in case as different keys. It SHALL save each response body of up to 16,777,215 bytes that the server accepts in one packet. If the connection uses `utf8mb4`, it SHALL save all Unicode characters, whatever the default character set of the database is.

#### Scenario: Keys that differ only in case

- **GIVEN** a record exists for the key `CaseKey-1`
- **WHEN** an application looks up and claims the key `casekey-1` with another fingerprint
- **THEN** the lookup returns no record for that key
- **AND** the claim succeeds

#### Scenario: Response larger than 64 KB

- **WHEN** an application completes a key with a response body of 70,000 bytes
- **THEN** the operation succeeds
- **AND** a lookup returns the same body

#### Scenario: Database with another default character set

- **GIVEN** a database whose default character set is `latin1`, and a connection that uses `utf8mb4`
- **WHEN** an application completes a key with a response body that contains an emoji
- **THEN** a lookup returns the same body

### Requirement: The store reads headers from a JSON column of MySQL

On MySQL, the store SHALL return the saved response headers if the `response_headers` column of an existing table has the type `JSON` or a text type.

#### Scenario: Replay from a JSON column

- **GIVEN** a MySQL table whose `response_headers` column has the type `JSON`
- **WHEN** an application completes a key and looks it up
- **THEN** the lookup returns the headers that the application saved

### Requirement: A new PostgreSQL table accepts only known status values

If the PostgreSQL store or the Bun SQL store creates a table on PostgreSQL, the table SHALL reject a `status` other than `processing` and `complete`. The store SHALL NOT add this constraint to a table that exists.

#### Scenario: Unknown status in a new table

- **GIVEN** a PostgreSQL table that the PostgreSQL store or the Bun SQL store created
- **WHEN** a client inserts a row with the status `unknown`
- **THEN** the database rejects the row

#### Scenario: Existing table without the constraint

- **GIVEN** a PostgreSQL table without a constraint on `status`
- **WHEN** a new store instance starts and runs its operations
- **THEN** each operation succeeds
- **AND** the table still has no constraint on `status`

### Requirement: The stores read headers from a JSON column of PostgreSQL

On PostgreSQL, the PostgreSQL store and the Bun SQL store SHALL return the saved response headers if the `response_headers` column of an existing table has the type `JSON`, `JSONB` or a text type.

#### Scenario: Replay from a JSON or JSONB column of PostgreSQL

- **GIVEN** a PostgreSQL table whose `response_headers` column has the type `JSON` or `JSONB`
- **WHEN** an application completes a key and looks it up
- **THEN** the lookup returns the headers that the application saved
