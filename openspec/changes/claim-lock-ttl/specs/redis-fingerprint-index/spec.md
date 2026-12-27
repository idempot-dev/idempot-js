# Spec Delta

## ADDED Requirements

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
