# Design

## Context

See `proposal.md` for the motivation. `selectResponseFormat` in `packages/core/src/content-negotiation.js` goes through the media ranges in the order of their weights and returns the first supported match. `parseAcceptHeader` makes that list. Both are exports of `@idempot/core`. Only the request flow calls `selectResponseFormat`.

The rules come from [RFC 9110, section 12.5.1](https://www.rfc-editor.org/rfc/rfc9110.html#section-12.5.1) (precedence), [section 12.4.2](https://www.rfc-editor.org/rfc/rfc9110.html#section-12.4.2) (weights) and [section 8.3.1](https://www.rfc-editor.org/rfc/rfc9110.html#section-8.3.1) (letter case), read on 2026-12-26.

## Goals / Non-Goals

**Goals:**

- Follow the precedence rules of the RFC for the three supported formats.
- Keep the result for a header without weights and uppercase letters, and for a header without wildcards, a weight of 0 and uppercase letters.

**Non-Goals:**

- A `406` response.
- A strict parser that refuses an invalid header.
- Commas and semicolons in quoted parameter values. See the risks.
- The `Accept` header for the responses of the application.

## Decisions

### 1. Go through the formats, not through the media ranges

For each supported format, find the most specific media range that matches it. The list from `parseAcceptHeader` has the highest weight first, so the first occurrence of a repeated range gives its highest weight. Keep the formats with the highest weight above 0. If more than one is left, go through the ranges with that weight in the order of the header. The first range that matches one of these formats decides, and the order of `SUPPORTED_FORMATS` applies in that range.

Alternatives:

- For the same weight, select the format whose most specific range comes first. For `*/*, application/*`, the result then changes from `application/problem+json` to `text/markdown`, although the header has no weights. The RFC section on precedence gives no rule for the same weight, so the current result stays.
- Skip the ranges with the weight 0 in the current loop. For `application/problem+json;q=0, */*`, the wildcard then still selects the format that the client refused.
- Use a package such as `negotiator`. The rules for three formats need only some lines, and the package adds a dependency to each installation.

### 2. Change the letter case in `parseAcceptHeader`

`parseAcceptHeader` gives the media types in lower case and accepts `q` and `Q`. All callers then compare the same form. The output of a public function changes, but only for a header with uppercase letters. The list still contains the ranges with the weight 0, because the selection needs them.

Alternative: change the letter case only in `selectResponseFormat`. Each other caller of `parseAcceptHeader` then has to know that rule.

### 3. Keep the parser for weights

The weight is the number at the start of the value, so `0.5abc` is 0.5. A strict parser follows the grammar of the RFC, but it changes the result for clients that send such a value, and no client gains from it.

### 4. Send the default if the client accepts no format

The status code and the problem are more important to the client than the format. The RFC says that a server can ignore the preference ([section 12.4.3](https://www.rfc-editor.org/rfc/rfc9110.html#section-12.4.3)). A `406` hides the cause of the error.

### 5. Compare with a model in the property tests

The tests make a list of media ranges and weights, and write a header from it with random letter case and whitespace. A model calculates the expected format from the list, not from the header. The model gives each format a weight and sorts the formats. It does not use the position in a sorted list, so that it does not repeat the code.

The first test commit pins the current result, also where it is wrong. The model then covers only headers for which the current code is correct.

## Risks / Trade-offs

- [An application uses `parseAcceptHeader` and compares with uppercase letters] → Only a header with uppercase letters has a different result. The subject of the commit names the change, because the release notes contain the subjects.
- [A client that sends `text/*, text/markdown;q=0.1, application/json;q=0.5` now gets JSON and not Markdown] → This is the result that the RFC gives.
- [A comma or a semicolon in a quoted parameter value splits the value] → This occurs also before the change. The three formats have no such parameter in common use, and the worst result is a different format.
