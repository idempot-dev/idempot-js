# response-replay Specification

## Purpose

Defines which response headers the adapters can store and reuse on an idempotent retry. These requirements describe library policy.

## Requirements

### Requirement: Stored responses exclude Set-Cookie

Every framework adapter SHALL exclude all `Set-Cookie` values from new response records, regardless of the case of the header name. The adapter SHALL leave cookies on the original response unchanged.

#### Scenario: The original response keeps its cookies

- **GIVEN** a handler that sets more than one `Set-Cookie` value
- **WHEN** the adapter sends and stores the original response
- **THEN** the original response includes all of its cookies
- **AND** the stored response contains no `Set-Cookie` header

### Requirement: Replays exclude Set-Cookie from stored records

Every framework adapter SHALL exclude all stored `Set-Cookie` values from a replay, regardless of the case of the header name. This rule SHALL apply to all stored responses, including records from older versions and records found after a claim conflict. The adapter SHALL preserve the existing behavior for the status, body, replay marker, and other headers.

#### Scenario: A legacy record replays without its cookie

- **GIVEN** a stored response with a mixed-case `Set-Cookie` header and a custom header
- **WHEN** a duplicate request replays that response
- **THEN** the replay contains no stored `Set-Cookie` value
- **AND** the replay preserves the stored status, body, and custom header
- **AND** the replay carries `x-idempotent-replayed: true`

#### Scenario: A record found after a claim conflict replays without its cookie

- **GIVEN** a duplicate request that finds a completed response after another request wins the claim for the same key
- **AND** the completed response contains a stored `Set-Cookie` header
- **WHEN** the adapter replays that response
- **THEN** the replay contains no stored `Set-Cookie` value

### Requirement: Replays preserve cookies set for the current request

The adapter SHALL NOT remove `Set-Cookie` values that other middleware sets for the current request as part of the replay filter.

#### Scenario: Normal replay keeps only the current request's cookies

- **GIVEN** a duplicate request for which other middleware sets a cookie
- **AND** the stored response contains a different `Set-Cookie` value
- **WHEN** the adapter replays that response on the initial lookup
- **THEN** the response contains only the cookie that middleware set for the current request

#### Scenario: Replay after a claim conflict keeps only the current request's cookies

- **GIVEN** a duplicate request for which other middleware sets a cookie
- **AND** the adapter finds a completed response with a different `Set-Cookie` value after a claim conflict
- **WHEN** the adapter replays that response
- **THEN** the response contains only the cookie that middleware set for the current request
