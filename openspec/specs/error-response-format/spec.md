# error-response-format Specification

## Purpose

Defines how the `Accept` header of a request selects the format of an error response that the middleware makes, so that a client gets a format that it can read.

## Requirements

### Requirement: The supported formats have a fixed order

The middleware SHALL support the formats `application/problem+json`, `application/json` and `text/markdown`, in this order of preference. If the request has no `Accept` header, or an empty one, the middleware SHALL select `application/problem+json`.

#### Scenario: No header

- **WHEN** a request without an `Accept` header gets an error response
- **THEN** the format is `application/problem+json`

#### Scenario: All formats are equal

- **WHEN** the header is `*/*`
- **THEN** the format is `application/problem+json`

### Requirement: The most specific media range gives the weight

The weight of a format SHALL be the weight of the most specific media range that matches it: first the media type, then the type with a wildcard such as `text/*`, then `*/*`. A format that no media range matches is not acceptable. If the most specific range occurs more than one time, its highest weight applies.

#### Scenario: Media type and wildcard

- **WHEN** the header is `text/*;q=0.9, text/markdown;q=0.1, application/json;q=0.5`
- **THEN** the format is `application/json`

#### Scenario: Repeated media type

- **WHEN** the header is `text/markdown;q=0.1, application/json;q=0.5, text/markdown;q=0.9`
- **THEN** the format is `text/markdown`

### Requirement: The highest weight selects the format

The middleware SHALL select the acceptable format with the highest weight. If more than one format has this weight, the first media range in the header that has the same weight and matches one of these formats SHALL decide. If that range matches more than one of them, the order of preference applies.

#### Scenario: Different weights

- **WHEN** the header is `application/json;q=0.8, text/markdown;q=0.9`
- **THEN** the format is `text/markdown`

#### Scenario: Same weight

- **WHEN** the header is `text/markdown, application/json`
- **THEN** the format is `text/markdown`

#### Scenario: Same weight from a wildcard

- **WHEN** the header is `application/*`
- **THEN** the format is `application/problem+json`

#### Scenario: Wildcard before a media type

- **WHEN** the header is `*/*, application/json`
- **THEN** the format is `application/problem+json`

#### Scenario: Two wildcards

- **WHEN** the header is `*/*, application/*`
- **THEN** the format is `application/problem+json`

#### Scenario: Wildcard with a lower weight

- **WHEN** the header is `*/*;q=0.1, text/markdown, application/json`
- **THEN** the format is `text/markdown`

#### Scenario: Same weight and a repeated media type

- **WHEN** the header is `text/markdown;q=0.1, application/json;q=0.9, text/markdown;q=0.9`
- **THEN** the format is `application/json`

### Requirement: A weight of 0 refuses a format

A format with the weight 0 is not acceptable. The middleware SHALL NOT select it if a different supported format is acceptable.

#### Scenario: Refused format and wildcard

- **WHEN** the header is `application/problem+json;q=0, */*`
- **THEN** the format is `application/json`

### Requirement: The default applies if no format is acceptable

If no supported format is acceptable, the middleware SHALL select `application/problem+json`. The status code of the error response SHALL NOT change.

#### Scenario: Unsupported media type

- **WHEN** the header is `text/html`
- **THEN** the format is `application/problem+json`

#### Scenario: Only a refused format

- **WHEN** the header is `text/markdown;q=0`
- **THEN** the format is `application/problem+json`

#### Scenario: All formats refused

- **WHEN** a request without the required key has the header `*/*;q=0`
- **THEN** the status code is `400` and the format is `application/problem+json`

### Requirement: Letter case and optional whitespace have no effect

The middleware SHALL ignore the letter case of media types and of the parameter name `q`. It SHALL ignore spaces and tabs around commas, semicolons and the equals sign.

#### Scenario: Uppercase media type

- **WHEN** the header is `TEXT/Markdown`
- **THEN** the format is `text/markdown`

#### Scenario: Uppercase name of the weight

- **WHEN** the header is `text/markdown;Q=0.1, application/json;q=0.5`
- **THEN** the format is `application/json`

### Requirement: Other parameters and invalid weights have no effect

The middleware SHALL ignore each parameter other than `q`. The weight is the decimal number at the start of the value of `q`. If there is no such number, or it is not from 0 through 1, that `q` SHALL have no effect. If `q` occurs more than one time, the last valid weight applies. Without a valid weight, the weight is 1.

#### Scenario: Media type with a parameter

- **WHEN** the header is `application/json;version=1`
- **THEN** the format is `application/json`

#### Scenario: Invalid weight

- **WHEN** the header is `application/json;q=0.5, text/markdown;q=abc`
- **THEN** the format is `text/markdown`

#### Scenario: Text after the number

- **WHEN** the header is `application/json;q=0.5abc, text/markdown;q=0.6`
- **THEN** the format is `text/markdown`

#### Scenario: Repeated weight

- **WHEN** the header is `application/json;q=0.5;q=abc, text/markdown;q=0.6`
- **THEN** the format is `text/markdown`

### Requirement: An error formatter changes the content type of the JSON formats

If the application has an `errorFormatter` and the selected format is a JSON format, the middleware SHALL send the content type `application/json` for the body that the formatter makes. This applies also if the client refused `application/json`. The formatter SHALL NOT change a Markdown response.

#### Scenario: Default format with a formatter

- **WHEN** the application has an `errorFormatter` and a request without an `Accept` header gets an error response
- **THEN** the content type is `application/json`

#### Scenario: Markdown with a formatter

- **WHEN** the application has an `errorFormatter` and the header is `text/markdown`
- **THEN** the content type is `text/markdown`
