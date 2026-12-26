# Proposal

## Why

No spec says which requests get the same fingerprint. Probes of `generateFingerprint` found three groups of wrong results:

- A wildcard, a slice or a filter in `excludeFields`, for example `$.items[*]`, does not exclude the first item of an array. A retry that differs only there gets a `422`.
- Some bodies cause a `500` with `excludeFields`. Examples are an entry that matches the `length` of an array or a string, and a filter such as `$.items[?(@.k==1)]` if an item is `null`.
- If a JSON body has some thousands of nested levels, the client gets a `500`, although the body is the problem.

## What Changes

- Property tests specify which bodies get the same fingerprint, and what `excludeFields` removes.
- Each item that a JSONPath matches is excluded, also the first one.
- An entry that matches the `length` of an array, or a part of a string, has no effect. A filter that fails on an item does not match that item.
- The order of the entries in `excludeFields` has no effect.
- A body with too many nested levels gets a `400` problem response. The middleware does not claim the key, and the handler does not run.
- The documentation describes the new error, the items of arrays in `excludeFields`, and the limits of number precision.

If `excludeFields` has a wildcard, a slice or a filter that matches the first item of an array, the fingerprint of such a body changes. The same applies to a wildcard or a filter that matches a field with an empty name, and to entries whose order had an effect. A retry of a request from before the upgrade then gets a `422` until the record expires.

## Capabilities

### New Capabilities

- `request-fingerprint`: which request bodies are the same payload, what `excludeFields` removes, and what occurs if the middleware cannot make a fingerprint of a body.

### Modified Capabilities

None.

## Impact

- Code: `fingerprint.js`, `request-flow.js` and `problem-json.js` in `packages/core/src`. The adapters do not change.
- Tests: a new property test file for the fingerprint, the tests of the request flow, the shared suite of the adapters, and the tests on Bun.
- Documentation: `docs/guide/configuration.md` and `docs/reference/errors.md`.
- Draft specification: section 2.4 lets the resource select the fingerprint algorithm. The draft does not define an error for a body that has no fingerprint, so the `400` is library policy.
- Out of scope: the method and the URL in the fingerprint (issue #260), and the selection of the response format from the `Accept` header.
