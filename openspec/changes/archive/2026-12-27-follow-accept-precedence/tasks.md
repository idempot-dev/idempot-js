# Tasks

## 1. Pin the current behavior

- [x] 1.1 In `packages/core/tests/content-negotiation.test.js`, add a table of headers with the current result of `selectResponseFormat`. Include each scenario of the spec that has a header, also where the current result is wrong.
- [x] 1.2 Add the current result of `parseAcceptHeader` for uppercase letters, a weight of 0, whitespace, an unknown parameter, more than one `q`, and the weights `0.5abc`, `0abc`, `0x1`, `0.`, `1e-1`, `abc`, `2`, `-1` and an empty value.
- [x] 1.3 Add `packages/core/tests/content-negotiation.properties.test.js` with the model of the spec. Use only lower case. Cover headers without weights, and headers with weights above 0 and without wildcards. Include repeated media types.
- [x] 1.4 Make sure that `packages/core/tests/request-flow.test.js` pins the content type with an `errorFormatter` for no header, a JSON format and Markdown. Add the missing cases.
- [x] 1.5 Run the property tests with 100 random seeds. Break the code on purpose in some places and make sure that a test fails each time.
- [x] 1.6 Commit as `test(core)`.

## 2. Follow the rules for the selection

- [x] 2.1 Change `parseAcceptHeader`: media types in lower case, and `q` in each letter case. Correct its JSDoc.
- [x] 2.2 Change `selectResponseFormat` as decision 1 of the design says.
- [x] 2.3 Change the expected values in the tables. Remove the limits from the headers in the property tests.
- [x] 2.4 Add a test to `packages/core/tests/request-flow.test.js`: a request without the required key and with `Accept: */*;q=0` gets the status code `400` and `application/problem+json`.
- [x] 2.5 Update the content negotiation section of `docs/reference/errors.md` and the row of `parseAcceptHeader` in `docs/reference/core.md`.
- [x] 2.6 Run the property tests with 100 random seeds and break the new code on purpose, as in 1.5.
- [x] 2.7 Commit 2.1 to 2.5 as one `fix(core)` commit. Its subject names the lower-case media types.

## 3. Final checks

- [x] 3.1 Run `pnpm test:container:exec pnpm verify`, `pnpm docs:build` and `openspec validate follow-accept-precedence --strict`.
