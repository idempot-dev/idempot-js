# record-identity Specification

## Purpose

Defines which requests belong to the same operation, so that a client gets a stored response only for a retry of its own request, and not for a different endpoint or a different user.

## Requirements

### Requirement: A record belongs to one operation

The middleware SHALL identify a record by the HTTP method, the path, the user from `scope` and the idempotency key. A request that differs in one of these SHALL NOT get the response of that record, or an error because of it.

#### Scenario: Same key on a different path

- **GIVEN** a completed `POST /orders` with a key
- **WHEN** a client sends the same key and body to `POST /orders/1/cancel`
- **THEN** the handler of `/orders/1/cancel` runs and the client gets its response

#### Scenario: Same key with a different method

- **GIVEN** a completed `POST /orders/1` with a key
- **WHEN** a client sends the same key and body to `PATCH /orders/1`
- **THEN** the handler for `PATCH` runs

#### Scenario: Same key and a different body on a different path

- **GIVEN** a completed `POST /orders` with a key
- **WHEN** a client sends the same key with a different body to `POST /payments`
- **THEN** the handler of `/payments` runs

#### Scenario: Request in progress on a different path

- **GIVEN** a `POST /orders` with a key that is still in progress
- **WHEN** a client sends the same key and body to `POST /payments`
- **THEN** the handler of `/payments` runs

#### Scenario: Retry of the same request

- **GIVEN** a completed `POST /orders` with a key
- **WHEN** a client sends the same request again
- **THEN** the client gets a replay and the handler does not run

### Requirement: The path is the path that the server received

The middleware SHALL compare the path as text, as the framework gives it for the received request, with the prefix of a router and before a rewrite. The middleware SHALL NOT normalize letter case, a slash at the end or percent encoding. The scheme, the host and the port SHALL NOT be part of the identity.

#### Scenario: Different host

- **GIVEN** a completed request with a key
- **WHEN** a client sends the same request with a different `Host` header
- **THEN** the client gets a replay

#### Scenario: Slash at the end

- **GIVEN** a completed `POST /orders` with a key, and a framework that sends `/orders` and `/orders/` to the same handler
- **WHEN** a client sends the same key and body to `POST /orders/`
- **THEN** the handler runs

#### Scenario: Rewritten URL

- **GIVEN** a server that rewrites `/v1/orders` and `/v2/orders` to `/orders`, and a completed `POST /v1/orders` with a key
- **WHEN** a client sends the same key and body to `POST /v2/orders`
- **THEN** the handler runs

#### Scenario: Mounted router

- **GIVEN** the same router at `/v1` and at `/v2`, and a completed `POST /v1/orders` with a key
- **WHEN** a client sends the same key and body to `POST /v2/orders`
- **THEN** the handler runs

### Requirement: The query string is part of the payload

In one operation, a request with the same key and a different query string SHALL get the `422` response for a different payload. The middleware SHALL compare the query string as text. `excludeFields` has no effect on it.

#### Scenario: Different query string

- **GIVEN** a completed `POST /orders?dryRun=true` with a key
- **WHEN** a client sends the same key and body to `POST /orders?dryRun=false`
- **THEN** the client gets a `422` and the handler does not run

#### Scenario: Same payload with a new key and a different query string

- **GIVEN** a completed `POST /orders?dryRun=true` with a key
- **WHEN** a client sends the same body with a new key to `POST /orders?dryRun=false`
- **THEN** the handler runs

### Requirement: A repeated payload conflicts only in the same scope

A request with a new key and the payload of an existing record SHALL get a `409` only if the method, the path and the user are the same.

#### Scenario: Same path and user

- **GIVEN** a completed `POST /orders` with key A
- **WHEN** the same user sends the same body with key B to `POST /orders`
- **THEN** the client gets a `409`

#### Scenario: No body on different paths

- **GIVEN** a completed `POST /jobs/1/start` without a body, with key A
- **WHEN** a client sends `POST /jobs/2/start` without a body, with key B
- **THEN** the handler runs

#### Scenario: Different user

- **GIVEN** a completed `POST /orders` of user 1 with key A
- **WHEN** user 2 sends the same body with key B to `POST /orders`
- **THEN** the handler runs

### Requirement: The application can separate users

If the application has a `scope` function, the middleware SHALL call it with the request of the framework and use the result as the user of the request. A valid result is a string that is not empty, or a safe integer, which is equal to its decimal text.

#### Scenario: Two users with the same request

- **GIVEN** a completed request of user 1 with a key
- **WHEN** user 2 sends the same key and body to the same path
- **THEN** the handler runs, and user 2 does not get the response of user 1

#### Scenario: Two users with the same key and different bodies

- **GIVEN** a completed request of user 1 with a key
- **WHEN** user 2 sends the same key with a different body to the same path
- **THEN** the handler runs, and user 2 gets no `422`

#### Scenario: Retry of the same user

- **GIVEN** a completed request of user 1 with a key
- **WHEN** user 1 sends the same request again
- **THEN** user 1 gets a replay

#### Scenario: Integer and text

- **GIVEN** a completed request with a key, for which `scope` returned the integer 42
- **WHEN** a client sends the same request, and `scope` returns the text `42`
- **THEN** the client gets a replay

### Requirement: A request without a user has its own scope

If there is no `scope` function, or if it returns `undefined`, the request SHALL have no user. Requests without a user share their keys on the same method and path. They SHALL NOT share a record with a request that has a user.

#### Scenario: Two requests without a user

- **GIVEN** `scope` returns `undefined`, and a completed request with a key
- **WHEN** a client sends the same request again
- **THEN** the client gets a replay

#### Scenario: Request without a user after a request with a user

- **GIVEN** a completed request of user 1 with a key
- **WHEN** a client sends the same request, and `scope` returns `undefined`
- **THEN** the handler runs

### Requirement: A failed scope refuses the request

If `scope` throws or returns a value that is not valid, the middleware MUST refuse the request with status `503` and a problem response with `retryable` `true`. It MUST NOT use the store or run the handler. `null`, an empty string and a promise are not valid values.

#### Scenario: The function throws

- **WHEN** `scope` throws for a request with a valid key
- **THEN** the client gets a `503` problem response, and the handler does not run
- **AND** the store gets no call

#### Scenario: Null in place of a user

- **WHEN** `scope` returns `null`
- **THEN** the client gets a `503` problem response, and the handler does not run

#### Scenario: Promise

- **WHEN** `scope` returns a promise that rejects
- **THEN** the client gets a `503` problem response, and the process gets no unhandled rejection

#### Scenario: Content of the response and the log

- **WHEN** `scope` throws an error with a message
- **THEN** the response does not contain the message
- **AND** the middleware logs the cause

#### Scenario: Failure after a recovery

- **WHEN** `scope` fails, then gives a valid result, then fails with the same cause
- **THEN** the log has an entry for each of the two failures

### Requirement: The scope applies only to requests that use a key

The middleware SHALL call `scope` only for a request that it processes and that has a valid key.

#### Scenario: Request without a key

- **WHEN** `required` is `false` and a request has no key
- **THEN** the handler runs and `scope` gets no call

#### Scenario: Invalid key

- **WHEN** a request has a key that is too short
- **THEN** the client gets a `400` and `scope` gets no call

### Requirement: Records from earlier versions apply until they expire

If an operation has no record, the middleware SHALL use a record that an earlier version saved for the same key. That record applies by the rules of the earlier version: it has no method, path, query string or user. A record of an earlier version with a different key SHALL have no effect.

#### Scenario: Retry after an upgrade

- **GIVEN** a completed record from an earlier version
- **WHEN** a client sends the same key and body
- **THEN** the client gets a replay and the handler does not run

#### Scenario: Different payload after an upgrade

- **GIVEN** a completed record from an earlier version
- **WHEN** a client sends the same key with a different body
- **THEN** the client gets a `422`

#### Scenario: Request in progress during an upgrade

- **GIVEN** a record in progress from an earlier version
- **WHEN** a client sends the same key and body
- **THEN** the client gets the `409` for a request in progress

#### Scenario: Record that cannot be replayed

- **GIVEN** a completed record from an earlier version without a response
- **WHEN** a client sends the same key and body
- **THEN** the client gets a `409` and the handler does not run

#### Scenario: Expired record

- **GIVEN** an expired record from an earlier version
- **WHEN** a client sends the same key and body
- **THEN** the handler runs

#### Scenario: Same payload with a different key

- **GIVEN** a completed record from an earlier version with key A
- **WHEN** a client sends the same body with key B
- **THEN** the handler runs

### Requirement: A client cannot name the record of another operation

A client SHALL NOT be able to send a key that selects the stored record of a different operation, also if it knows the stored key of that record.

#### Scenario: Stored key as a client key

- **GIVEN** a completed request of user 1
- **WHEN** user 2 sends the stored key of that record as its idempotency key
- **THEN** the client gets a `400`

### Requirement: Error responses do not show the stored identity

If a problem response has `idempotency_key`, its value SHALL be the key that the client sent. A problem response SHALL NOT contain the stored key or the user.

#### Scenario: Conflict

- **GIVEN** a completed request of user 1 with a key
- **WHEN** user 1 sends the same key with a different body
- **THEN** the `422` response has the key of the client in `idempotency_key`
