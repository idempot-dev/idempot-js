# option-validation Specification

## Purpose

Defines which middleware options are valid and which error an invalid option causes, so that a configuration mistake stops the application at startup and does not change its behavior without a message.

## Requirements

### Requirement: Valid options are accepted

The validation SHALL accept each combination of valid options. An option that is absent or `undefined` is valid. The middleware makes sure separately that there is a `store`.

#### Scenario: Options at their limits

- **WHEN** `ttlMs` is 1 or 31536000000, `lockTtlMs` is 1 or 31536000000, `minKeyLength` and `maxKeyLength` are both 21 or both 255, or `resilience.errorThresholdPercentage` is 0 or 100
- **THEN** the validation accepts the options

#### Scenario: No options

- **WHEN** the options are absent, `undefined` or an empty object
- **THEN** the validation accepts them

#### Scenario: Empty entries in excludeFields

- **WHEN** `excludeFields` contains `null` or `undefined`
- **THEN** the validation accepts the options

### Requirement: Unknown options are rejected

The validation MUST reject an option name that it does not know, at the top level and in `resilience`. The error MUST contain the name, and the name of a `resilience` option MUST have the prefix `resilience.`.

#### Scenario: Unknown option at the top level

- **WHEN** the options contain `ttl`
- **THEN** the validation throws `Unknown option: ttl`

#### Scenario: Misspelled resilience option

- **WHEN** `resilience` contains `timeoutMS`
- **THEN** the validation throws `Unknown option: resilience.timeoutMS`

#### Scenario: Unknown option without a value

- **WHEN** `resilience` contains `timeoutMS` with the value `undefined`
- **THEN** the validation throws `Unknown option: resilience.timeoutMS`

### Requirement: An invalid value names its option

If one option has an invalid value and all other options are valid, the validation MUST throw an error that names the invalid option. The exception is a JSONPath without a field in `excludeFields`: the error MUST contain the JSONPath.

#### Scenario: One invalid value among valid options

- **WHEN** `resilience.errorThresholdPercentage` is 101 and all other options are valid
- **THEN** the validation throws `resilience.errorThresholdPercentage must be between 0 and 100`

#### Scenario: Null value

- **WHEN** `ttlMs` is `null` and all other options are valid
- **THEN** the validation throws `ttlMs cannot be null`

#### Scenario: JSONPath without a field

- **WHEN** `excludeFields` contains `$.` and all other options are valid
- **THEN** the validation throws `Invalid JSONPath: $.`

### Requirement: Key length limits have bounds

`minKeyLength` and `maxKeyLength` MUST each be an integer from 21 to 255. `maxKeyLength` MUST NOT be less than `minKeyLength`.

#### Scenario: Maximum below the lower bound

- **WHEN** `maxKeyLength` is 20, and `minKeyLength` is valid or absent
- **THEN** the validation throws `maxKeyLength must be at least 21`

#### Scenario: Maximum below the minimum

- **WHEN** `minKeyLength` is 30 and `maxKeyLength` is 29
- **THEN** the validation throws `maxKeyLength must be greater than or equal to minKeyLength`

### Requirement: Options must be an object

The validation MUST reject options that are `null`, an array, or not an object.

#### Scenario: Null as options

- **WHEN** the options are `null`
- **THEN** the validation throws `options cannot be null`

#### Scenario: Array as options

- **WHEN** the options are an array
- **THEN** the validation throws `options must be an object`

### Requirement: The lock time has bounds

`lockTtlMs` MUST be an integer from 1 to 31536000000. A value above `ttlMs` is valid, because the default of `lockTtlMs` can be above a short `ttlMs`.

#### Scenario: Lock time of zero

- **WHEN** `lockTtlMs` is 0 and all other options are valid
- **THEN** the validation throws `lockTtlMs must be greater than 0`

#### Scenario: Lock time above one year

- **WHEN** `lockTtlMs` is 31536000001 and all other options are valid
- **THEN** the validation throws `lockTtlMs must be less than or equal to 1 year (31536000000ms)`

#### Scenario: Lock time above the record time

- **WHEN** `lockTtlMs` is 60000 and `ttlMs` is 1000
- **THEN** the validation accepts the options

### Requirement: The scope is a function

`scope` MUST be a function. The validation MUST NOT call it.

#### Scenario: Text in place of a function

- **WHEN** `scope` is `"user"` and all other options are valid
- **THEN** the validation throws `scope must be a function`

#### Scenario: Null

- **WHEN** `scope` is `null` and all other options are valid
- **THEN** the validation throws `scope cannot be null`

#### Scenario: Function

- **WHEN** `scope` is a function and all other options are valid
- **THEN** the validation accepts the options
