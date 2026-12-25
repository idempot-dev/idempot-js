# Spec Delta

## ADDED Requirements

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
