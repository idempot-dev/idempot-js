# redis-fingerprint-index Specification

## Purpose

Defines when the Redis store can publish a fingerprint entry and which records it can return for a fingerprint lookup. All requirements below apply only when no physical Redis key can be both a record key and a fingerprint index key.

## Requirements

### Requirement: Rejected claims leave records and index entries unchanged

A rejected claim for an existing key SHALL raise `IdempotencyKeyExistsError`. It SHALL NOT change any record or fingerprint entry, including its expiry deadline.

#### Scenario: Rejected fingerprint has no entry

- **GIVEN** a key has a record and its fingerprint entry points to that record
- **WHEN** a claim for the same key specifies a different fingerprint with no entry
- **THEN** the store rejects the claim with `IdempotencyKeyExistsError`
- **AND** the existing record and its fingerprint entry remain unchanged
- **AND** the rejected fingerprint has no entry and returns no fingerprint match

#### Scenario: Rejected fingerprint already points to another record

- **GIVEN** two different keys have records with different fingerprints
- **WHEN** a claim for the first key specifies the second record's fingerprint
- **THEN** the store rejects the claim with `IdempotencyKeyExistsError`
- **AND** the second fingerprint still resolves to the second record

#### Scenario: A retry cannot extend expiry

- **GIVEN** a key has a record and its fingerprint entry points to that record
- **WHEN** a claim for the same key and fingerprint specifies a longer TTL
- **THEN** the store rejects the claim with `IdempotencyKeyExistsError`
- **AND** the record and fingerprint entry retain their original expiry deadlines

#### Scenario: Integer reply formatting does not affect claim rejection

- **GIVEN** the Redis client returns numbers as strings and a key already has a record
- **WHEN** a caller claims that key again
- **THEN** the store rejects the claim with `IdempotencyKeyExistsError`
- **AND** the existing record and index entry remain unchanged

### Requirement: Successful claims publish before another operation can intervene

Within one Redis command execution, a successful claim SHALL create the record and publish its fingerprint entry atomically. Both writes SHALL use the requested TTL rounded up to seconds.

#### Scenario: A delayed reply cannot replace a live pointer

- **GIVEN** the store claims a first key and its successful reply is delayed without a disconnect
- **WHEN** the first record expires and a second key claims the same fingerprint before the first caller receives its reply
- **THEN** delivery of the first reply does not change the index
- **AND** the fingerprint still resolves to the second record

### Requirement: The adapter does not retry claims after a transport error

The adapter SHALL NOT resend a failed command or change the client's reconnect behavior. If the client reports a timeout or transport failure, the adapter SHALL propagate that error without claiming that Redis rejected or rolled back the write.

#### Scenario: A lost reply with client resend disabled

- **GIVEN** Redis applies the first claim but the connection closes before the reply arrives
- **AND** the Redis client has automatic resend disabled and a finite command timeout
- **WHEN** the first record expires and a second key claims the same fingerprint before the first client reconnects
- **THEN** the first call fails without another claim attempt from the adapter
- **AND** the fingerprint still resolves to the second record after reconnect

### Requirement: Fingerprint lookup requires a matching record

The Redis store SHALL return a fingerprint match only if the referenced record exists and its fingerprint equals the requested fingerprint. This check SHALL NOT filter the result of the key lookup or modify the index.

#### Scenario: The referenced record has a different fingerprint

- **GIVEN** a fingerprint entry points to a record with a different fingerprint
- **WHEN** a caller looks up that entry's fingerprint and the referenced record's key
- **THEN** `byFingerprint` is `null`
- **AND** `byKey` contains the record
- **AND** the index entry remains unchanged

#### Scenario: The referenced record is missing

- **GIVEN** a fingerprint entry points to a missing record
- **WHEN** a caller looks up that fingerprint
- **THEN** `byFingerprint` is `null`
- **AND** the index entry remains unchanged

### Requirement: A fingerprint does not reserve a record key

The Redis store SHALL allow distinct, unclaimed keys to claim records with the same fingerprint. Each successful claim SHALL point the fingerprint entry to its own record.

#### Scenario: Two keys claim the same fingerprint

- **GIVEN** a successful claim for one key and fingerprint
- **WHEN** a caller claims a different, unclaimed key with the same fingerprint
- **THEN** the second claim succeeds and the fingerprint entry points to the second record
- **AND** each record remains available by its own key

### Requirement: Redis command errors remain distinct from claim rejection

The store SHALL propagate a Redis command error as an error other than `IdempotencyKeyExistsError`. If the index write fails after the record claim succeeds, the store SHALL leave that record to expire.

#### Scenario: The index write fails after the record claim

- **GIVEN** Redis accepts the record write but fails the index write
- **WHEN** the caller awaits the claim result
- **THEN** the caller receives the Redis command error
- **AND** the claimed record remains available by key for its remaining TTL
- **AND** Redis does not publish the fingerprint entry

### Requirement: A saved response renews its fingerprint entry

If a caller saves a response with its claim, the Redis store SHALL give the record and its fingerprint entry the same new expiry time, in one atomic operation. If the entry does not exist, the store SHALL create it. If the entry points to another key, the store MUST NOT change it.

#### Scenario: Fingerprint match after the lock time

- **GIVEN** a record with a saved response
- **WHEN** a caller looks up its fingerprint with a different key after the lock time and before the record expires
- **THEN** `byFingerprint` contains the record

#### Scenario: The entry points to another key

- **GIVEN** two keys have claims with the same fingerprint, and the entry points to the second key
- **WHEN** the caller of the first key saves its response
- **THEN** the entry still points to the second key and keeps its expiry time

#### Scenario: A lost claim does not change the index

- **GIVEN** another request claimed the key after the lock time ended
- **WHEN** the first request saves its response
- **THEN** the store does not change any record or fingerprint entry
