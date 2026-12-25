# Proposal

## Why

Express, Fastify, Hono and Bun each have their own copy of the request flow, so a change to the flow needs the same edit in four files (#382). Pull request #186 kept the copies as "settled decision KTD5", but neither the pull request nor the repository gives the reason. Since then, ten commits changed all four adapters.

Five open issues change the same flow or its inputs: #260, #262, #263, #264 and #282. If the flow moves first, each of them changes it in one place.

## What Changes

- Record the decision in `ARCHITECTURE.md`: the request flow is in core, and the adapters keep only the work that depends on their framework. This replaces KTD5.
- Add one internal module to `@idempot/core` that does the complete flow:
  - It validates the options and the key.
  - It looks up the record and claims the key.
  - It resolves a lost claim.
  - It builds each problem response.
  - It saves the response of the handler.
- Export the module from the subpath `@idempot/core/request-flow`. The documentation calls it internal, as it does for `@idempot/core/store-setup`.
- Change the four adapters to use the module, and delete their copies of the flow.
- Before the move, add tests for the parts of the current behavior that no test pins.

The behavior for clients, the options, the exports of the adapters and the store interface do not change, with one exception. If Hono or Bun cannot prepare a response for the store, for example because the body is too large for a string, the client now gets the response of the handler and not an error. The existing exports of `@idempot/core` stay, because custom adapters can use them.

Not in scope:

- The changes from #260, #262, #263, #264 and #282.
- A public interface for custom adapters. That decision can wait until these five issues are complete.
- How Express and Fastify capture a response. `captureNodeResponse` in core does this, and it does not change.

## Capabilities

### New Capabilities

None. This change is a refactor, so `.openspec.yaml` sets `skip_specs: true`.

### Modified Capabilities

None.

## Impact

- **Core:** a new `packages/core/src/request-flow.js` with unit tests, and a new entry in the export map of `packages/core/package.json`.
- **Adapters:** `packages/frameworks/{express,fastify,hono,bun}/index.js`.
- **Tests:** new cases in `packages/core/tests/framework-adapter-suite.js` and in the tests of each adapter.
- **Type checks:** the new subpath in `tsconfig.source.json`, `tsconfig.lint.json` and `tests/monorepo/declarations.test.js`.
- **Documentation:** `ARCHITECTURE.md`, `docs/reference/core.md` and `packages/core/README.md`.
- **Releases:** a minor release of `@idempot/core`, and a patch release of each package that depends on it. No package has a breaking change.
- **Spec compliance:** the responses for sections 2.6 and 2.7 of `SPEC.md` stay the same. This change adds no deviation. Two existing deviations from section 2.1 stay, because a correction changes the behavior for clients. The adapters do not parse the key as a structured field, so they accept a key without quotes. They also reject a key with a comma. #282 reports a possible deviation for 5xx responses, and that behavior also stays the same here.
- **Other open work:** pull requests #154 and #82 and the change `replay-header-allowlist` edit the same adapter files. The design gives the order.
