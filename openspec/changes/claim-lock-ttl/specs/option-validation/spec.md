# Spec Delta

## ADDED Requirements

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

## MODIFIED Requirements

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
