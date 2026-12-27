# Spec Delta

## ADDED Requirements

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
