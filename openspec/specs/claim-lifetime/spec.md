# claim-lifetime Specification

## Purpose

Defines how long a request holds its idempotency key, when the response of that request can be saved, and how long the response can be replayed. A request that stops must not block its key for the full replay time, and a late response must not replace the response of another request.

## Requirements

### Requirement: A request in progress holds its key for the lock time

A successful claim SHALL hold the key for `lockTtlMs`, or for `ttlMs` if that is less. A store MAY round this time up to the next second. During this time, a retry with the same key and payload MUST get a `409` response.

#### Scenario: Retry while the first request runs

- **GIVEN** a request claimed a key and its handler still runs
- **WHEN** a retry arrives before the lock time ends
- **THEN** the retry gets a `409` response and its handler does not run

#### Scenario: Retry after a crash

- **GIVEN** a request claimed a key, and its process stopped before it saved a response
- **WHEN** a retry arrives after the lock time and before `ttlMs` ends
- **THEN** the handler runs for the retry and its response is saved

#### Scenario: Different payload after a crash

- **GIVEN** a request claimed a key, and its process stopped before it saved a response
- **WHEN** a request with the same key and a different payload arrives after the lock time
- **THEN** the handler runs for that request

#### Scenario: Lock time longer than the record time

- **GIVEN** `lockTtlMs` is 60000 and `ttlMs` is 1000
- **WHEN** a request claims a key and does not save a response
- **THEN** the key is free after 1000 ms, rounded up to the next second if the store does so

#### Scenario: Default lock time

- **WHEN** the application does not set `lockTtlMs` or `ttlMs`
- **THEN** a claim holds its key for 15 minutes

### Requirement: A saved response is available for the record time

A saved response SHALL be available for replay for `ttlMs` after the store saves it. A store MAY round this time up to the next second.

#### Scenario: Replay after the lock time

- **GIVEN** a request saved its response
- **WHEN** a retry arrives after the lock time and before `ttlMs` ends
- **THEN** the retry gets the saved response and its handler does not run

#### Scenario: Different payload after the lock time

- **GIVEN** a request saved its response
- **WHEN** a request with the same key and a different payload arrives after the lock time and before `ttlMs` ends
- **THEN** that request gets a `422` response

### Requirement: The removal of expired records keeps renewed records

If a store removes expired records while another request claims one of them again or saves its response, the store MUST NOT remove the renewed record.

#### Scenario: New claim during the removal

- **GIVEN** a record expired and a lookup of another key starts to remove it
- **WHEN** a request claims the key of that record before the removal ends
- **THEN** the key stays claimed

### Requirement: Only the holder of a claim can save a response

If another request claimed the key, or if the record does not exist, a store MUST NOT change or create a record. It MUST reject the response with `IdempotencyClaimLostError`, unless it cannot tell the call from a repeat of a saved completion. The check and the write MUST be one atomic operation.

#### Scenario: Late response while the retry runs

- **GIVEN** the lock time of request A ended and request B claimed the key
- **WHEN** A saves its response while the handler of B runs
- **THEN** the store rejects the response of A
- **AND** the record of B stays in progress with the fingerprint of B

#### Scenario: Late response after the retry completed

- **GIVEN** the lock time of request A ended, and request B claimed the key and saved its response
- **WHEN** A saves its response
- **THEN** the store rejects the response of A
- **AND** a retry gets the response of B

#### Scenario: Both responses in the same millisecond

- **GIVEN** the lock time of request A ended and request B claimed the key
- **WHEN** B saves its response, and A saves its response in the same millisecond
- **THEN** a retry gets the response of B

#### Scenario: Late response without a record

- **GIVEN** the record of request A was deleted
- **WHEN** A saves its response
- **THEN** the store rejects the response and creates no record

#### Scenario: Late response before another claim

- **GIVEN** the lock time of request A ended and no other request claimed the key
- **WHEN** A saves its response
- **THEN** the store either saves it for `ttlMs`, or rejects it with `IdempotencyClaimLostError`

### Requirement: The same completion can run again

If a driver or a store sends the same completion again after an error, the second run SHALL succeed and SHALL NOT change the result.

#### Scenario: Lost reply to a completion

- **GIVEN** the database saved a response but the reply was lost
- **WHEN** the store sends the same completion again
- **THEN** the completion succeeds and the saved response stays the same

### Requirement: A lost claim does not affect the client or the circuit

If a store rejects a response because the claim is lost, the client of that request SHALL still get the response of its handler. The middleware SHALL log the error. The circuit breaker MUST NOT count it as a store failure.

#### Scenario: Lost claim in the middleware

- **WHEN** the store rejects a response with `IdempotencyClaimLostError`
- **THEN** the client gets the response of the handler
- **AND** the middleware logs the error

#### Scenario: Many lost claims

- **WHEN** more responses than the `volumeThreshold` are rejected because their claims are lost
- **THEN** the circuit stays closed

### Requirement: Stores without claims keep their behavior

The middleware SHALL accept a store that ignores `lockTtlMs` and returns no claim. With such a store, the claim and the response SHALL both use the time that starts at the claim and has the length `ttlMs`.

#### Scenario: Older store with a newer middleware

- **GIVEN** a store that uses only the key, the fingerprint and `ttlMs`
- **WHEN** a request saves its response and a retry arrives after the lock time and before `ttlMs` ends
- **THEN** the retry gets the saved response

#### Scenario: Older middleware with a newer store

- **WHEN** a caller claims a key without `lockTtlMs` and saves the response without a claim
- **THEN** the store saves the response, and the record keeps the expiry time of its claim
