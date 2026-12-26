# request-fingerprint Specification

## Purpose

Defines which request bodies count as the same payload, so that a retry gets the stored response and a different payload with the same key is refused.

## Requirements

### Requirement: The fingerprint uses the body that the adapter gives

The fingerprint SHALL use the text or the bytes that the adapter gives for the body. The requirements below apply to that text or those bytes. If the framework parsed the body, the adapter gives the text of a string without quotes, and an empty text for `null`, `false` and `0`.

#### Scenario: Parsed values without content

- **WHEN** the framework gives the parsed body `null` for one request and `0` for the other
- **THEN** the fingerprints are the same

### Requirement: Equivalent bodies have the same fingerprint

Two JSON bodies SHALL have the same fingerprint if they differ only in the order of object keys or in whitespace between tokens. Text and its UTF-8 bytes SHALL have the same fingerprint, if the text is well-formed Unicode and does not start with a byte order mark. A byte order mark at the start of UTF-8 bytes is not part of the body.

#### Scenario: Different key order and whitespace

- **WHEN** one body is `{"a":1,"b":{"c":2,"d":3}}` and the other is `{ "b": { "d": 3, "c": 2 }, "a": 1 }`
- **THEN** the fingerprints are the same

#### Scenario: Text and bytes

- **WHEN** one body is the text `{"name":"é"}` and the other is the UTF-8 bytes of that text
- **THEN** the fingerprints are the same

#### Scenario: Byte order mark

- **WHEN** one body is the UTF-8 bytes of `{"a":1}` with a byte order mark at the start, and the other is the same bytes without it
- **THEN** the fingerprints are the same

### Requirement: Different bodies have different fingerprints

Two JSON bodies with different values SHALL have different fingerprints, apart from collisions of the hash. The order of array items is part of the value. Two bodies that are not JSON SHALL have different fingerprints if their text or bytes differ.

#### Scenario: Different order of array items

- **WHEN** one body is `[1,2]` and the other is `[2,1]`
- **THEN** the fingerprints are different

#### Scenario: Whitespace in a body that is not JSON

- **WHEN** one body is the text `a b` and the other is the text `a  b`
- **THEN** the fingerprints are different

### Requirement: Numbers have the precision of JavaScript

The fingerprint SHALL use the JavaScript value of a JSON number. Numbers that become the same JavaScript value SHALL have the same fingerprint. A number that is too large for JavaScript SHALL have the fingerprint of `null`.

#### Scenario: Integers above the safe limit

- **WHEN** one body is `{"id":9007199254740992}` and the other is `{"id":9007199254740993}`
- **THEN** the fingerprints are the same

#### Scenario: Number that is too large

- **WHEN** one body is `{"n":1e999}` and the other is `{"n":null}`
- **THEN** the fingerprints are the same

### Requirement: Excluded fields do not change the fingerprint

If an entry of `excludeFields` matches a field of an object, the fingerprint SHALL be the same as without that field. An entry without the prefix `$.` matches a field at the root of the body. An entry with that prefix is a JSONPath. An empty entry has no effect. A filter applies to the original body, also to fields that other entries exclude. The order of the entries SHALL NOT change the fingerprint.

#### Scenario: Field at the root

- **WHEN** `excludeFields` is `["timestamp"]`, one body is `{"a":1,"timestamp":5}` and the other is `{"a":1}`
- **THEN** the fingerprints are the same

#### Scenario: Field in each item of an array

- **WHEN** `excludeFields` is `["$.items[*].traceId"]`, and two bodies differ only in the `traceId` of their items
- **THEN** the fingerprints are the same

#### Scenario: Order of the entries

- **WHEN** the body is `{"items":[{"k":0},{"k":1,"v":2}]}`, one request uses `["$.items[*].k","$.items[?(@.k==1)]"]` and the other uses the same entries in the opposite order
- **THEN** the fingerprints are the same

#### Scenario: Field that is not excluded

- **WHEN** `excludeFields` is `["timestamp"]`, and two bodies differ in the field `amount`
- **THEN** the fingerprints are different

### Requirement: Excluded array items do not change the fingerprint

If an entry of `excludeFields` matches an item of an array, the value of that item SHALL NOT change the fingerprint. This applies to each matched item, also to the first one. The number of items SHALL still change the fingerprint.

#### Scenario: All items match

- **WHEN** `excludeFields` is `["$.items[*]"]`, one body is `{"items":[1,2]}` and the other is `{"items":[8,9]}`
- **THEN** the fingerprints are the same

#### Scenario: A filter matches the first item

- **WHEN** `excludeFields` is `["$.items[?(@.k==1)]"]`, one body is `{"items":[{"k":1,"v":1}]}` and the other is `{"items":[{"k":1,"v":2}]}`
- **THEN** the fingerprints are the same

#### Scenario: Two filters match different items

- **WHEN** `excludeFields` is `["$.items[?(@.k==1)]","$.items[?(@.k==2)]"]`, one body is `{"items":[{"k":1},{"k":2}]}` and the other is `{"items":[{"k":1,"v":1},{"k":2,"v":2}]}`
- **THEN** the fingerprints are the same

#### Scenario: Different number of items

- **WHEN** `excludeFields` is `["$.items[*]"]`, one body is `{"items":[1,2]}` and the other is `{"items":[1,2,3]}`
- **THEN** the fingerprints are different

### Requirement: Entries that match no field or item have no effect

An entry of `excludeFields` that matches the `length` of an array, or the `length` or a character of a string, SHALL have no effect. A filter that fails on an item SHALL NOT match that item. A field of an object with the name `length` is a field as all others.

#### Scenario: Array at the root

- **WHEN** `excludeFields` is `["length"]` and the body is `[1,2]`
- **THEN** the fingerprint is the same as without `excludeFields`

#### Scenario: Nested array

- **WHEN** `excludeFields` is `["$.items.length"]` and the body is `{"items":[1,2]}`
- **THEN** the fingerprint is the same as without `excludeFields`

#### Scenario: String in place of an array

- **WHEN** `excludeFields` is `["$.items.length","$.items[0]"]` and the body is `{"items":"abc"}`
- **THEN** the fingerprint is the same as without `excludeFields`

#### Scenario: Filter on an item without fields

- **WHEN** `excludeFields` is `["$.items[?(@.k==1)]"]`, one body is `{"items":[null,{"k":1}]}` and the other is `{"items":[null,{"k":1,"v":2}]}`
- **THEN** the fingerprints are the same

#### Scenario: Object with a field named length

- **WHEN** `excludeFields` is `["length"]`, one body is `{"length":1}` and the other is `{"length":2}`
- **THEN** the fingerprints are the same

### Requirement: A body with too many nested levels is refused

If a body has more nested levels than the runtime can process, the middleware MUST refuse the request with status `400` and a problem response with `retryable` `false`. It MUST NOT claim the key or run the handler. The limit depends on the runtime. A body with 1000 nested levels MUST be accepted.

#### Scenario: Too many nested levels

- **WHEN** a client sends a valid key and a JSON body with more nested levels than the runtime can process
- **THEN** the client gets a `400` problem response with `retryable` `false` and the key in `idempotency_key`
- **AND** the store has no record of the key, and the handler does not run

#### Scenario: Corrected request

- **GIVEN** a request that was refused because of its nested levels
- **WHEN** the client sends the same key with a body that the runtime can process
- **THEN** the handler runs

#### Scenario: Many nested levels within the limit

- **WHEN** a client sends a valid key and a JSON body with 1000 nested levels
- **THEN** the handler runs

#### Scenario: Other errors while the middleware reads the body

- **WHEN** application code throws a different error while the middleware reads the body, for example a `RangeError` for an invalid date
- **THEN** the error handling of the framework gets that error, and the client does not get the `400` for nested levels
