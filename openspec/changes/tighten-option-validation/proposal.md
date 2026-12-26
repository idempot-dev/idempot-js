# Proposal

## Why

`validateIdempotencyOptions` accepts a `resilience` object with an unknown key. If a user writes `timeoutMS` in place of `timeoutMs`, there is no error and the default of 500 ms applies. The reference says that the function throws if an option is unknown or invalid (`docs/reference/core.md`).

The property tests do not show this. They repeat fixed inputs, accept any error at most limits, and almost never generate the upper limits.

## What Changes

- An unknown key in `resilience` causes the error `Unknown option: resilience.<key>`.
- A `maxKeyLength` below 21 causes the error `maxKeyLength must be at least 21`. The middleware already rejects these values, because its `minKeyLength` is always 21 or more. For middleware users, only the message changes. For a direct call without `minKeyLength`, the value is now an error.
- New property tests replace the tests in `packages/core/tests/validation.properties.test.js`. They pin the current behavior before the two fixes.

## Capabilities

### New Capabilities

- `option-validation`: which middleware options are valid, and the error for each invalid option

### Modified Capabilities

None.

## Impact

- **Code:** `packages/core/src/validation.js` and its tests. The framework adapters validate their options through core, so the fixes apply to all of them.
- **Users:** an application with an unknown `resilience` key fails at startup after the update. The option had no effect before. The fix is to correct or remove the key.
- **Release:** two `fix(core)` commits. The behavior now agrees with the reference, so this is not a breaking change. The subject of the commit for `resilience` says that unknown options are now rejected, because the release notes show the subject.
- **Documentation:** `docs/guide/configuration.md`.
- **Idempotency-Key specification:** no effect. The specification does not define how a library validates its configuration.
- **Dependencies:** none.
