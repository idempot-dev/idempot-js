# Proposal

## Why

A client selects the format of an error response with the `Accept` header. In three cases the middleware does not follow RFC 9110, and the client gets a format that it refused or did not prefer:

- A weight of 0 means "not acceptable", but `text/markdown;q=0` selects Markdown.
- Media types and the name `q` are case-insensitive, but `TEXT/Markdown` and `Q=0.1` have no effect.
- The most specific media range decides the weight of a media type. The middleware uses the first supported match in the order of the weights. For `application/problem+json;q=0, */*`, it thus sends the format that the client refused.

No spec covers the selection of the format.

## What Changes

- The middleware gives each supported format the weight of the most specific media range that matches it. It does not select a format with the weight 0 if the client accepts a different one.
- The middleware ignores the letter case of media types and of the name `q`.
- `parseAcceptHeader` gives the media types in lower case.
- If the client accepts no supported format, the middleware still sends `application/problem+json`.
- Property tests compare the selection with a model of the rules.

## Capabilities

### New Capabilities

- `error-response-format`: how the `Accept` header of a request selects the format of an error response.

### Modified Capabilities

None.

## Impact

- Code: `packages/core/src/content-negotiation.js`. The adapters and the stores do not change.
- API: `parseAcceptHeader` and `selectResponseFormat` are exports of `@idempot/core`. Their signatures do not change.
- Clients: a client gets a different format only if its header has a weight of 0, an uppercase letter, or a wildcard together with weights. The status code and the content of the problem do not change.
- Documentation: `docs/reference/errors.md` and `docs/reference/core.md`.
- `SPEC.md`: no effect. The draft for the `Idempotency-Key` header does not define the selection of a format.
