# Tasks

## 1. Baseline coverage

- [x] 1.1 Start from current `main` on a separate branch. Run `pnpm run test:coverage packages/core/tests/validation.test.js "packages/frameworks/*/*.test.js"` before changing code. Save the report for the comparison in 3.1. Report uncovered lines or branches in the replay helper and header capture paths.
- [x] 1.2 If the baseline shows gaps to address, ask Morgan where to add tests for current behavior: a standalone draft PR or this change. If Morgan chooses a separate PR, list it here as a prerequisite. Otherwise, add and run those tests before changing the behavior they cover.

## 2. Cookie exclusion

- [x] 2.1 Add core tests for a stored response with mixed-case `Set-Cookie`, multiple cookie values, and a custom header. Seed completed records for both replay paths in the adapter suites and in `tests/runtime/bun/`. Use the race store stub for replay after a claim conflict. Where middleware can set headers for a replay, give the request a cookie distinct from the stored cookies. Run the suites, including `pnpm test:bun`. Make sure that the assertions for exclusion of stored cookies fail before changing replay.
- [x] 2.2 Apply the shared predicate in `prepareCachedResponse()`. Rerun the core, adapter, and native Bun tests. Make sure that both paths preserve the input record, status, body, custom header, and replay marker. Make sure that only the exact current-request cookie list survives when middleware sets cookies.
- [x] 2.3 Add capture tests in all four adapter suites and in `tests/runtime/bun/`. Assert the original cookie values through an interface that preserves repeated header fields. Wait for `complete()` in Express and Fastify. Make sure that the capture assertions fail before applying the predicate at each capture point. Rerun the adapter suites and `pnpm test:bun`. Make sure that the original cookies remain and the stored header map contains exactly the other entries.
- [x] 2.4 Document the cookie exclusion in `docs/guide/configuration.md`. Distinguish TTL expiry from deletion and refer operators to backend cleanup if they need erasure. State the duplicate detection cost of removing unexpired records. Run `pnpm docs:build`.
- [x] 2.5 Prepare one `fix` squash commit with no breaking-release metadata. Include `packages/core/tests/replay-test-stores.js` and `tests/runtime/bun/bun-handler.test.js` in the commit. Include the cookie behavior change in the release notes for core and all four adapters. Note the added export in the core release notes. Rehearse the squash on a local `main` as specified in [design.md](design.md#migration-plan). Run `NPM_CONFIG_NPMCLIENT=pnpm pnpm exec multi-semantic-release --dry-run` and check the five required patch bumps. Record any other packages selected for release.
- [x] 2.6 Set the preview versions in the rehearsal clone only. Run `pnpm pack` for each adapter. Inspect each tarball's `package/package.json`. Make sure that each `@idempot/core` dependency accepts the fixed version and excludes earlier versions. Do not publish or commit the rehearsal changes.

## 3. Integration checks

- [x] 3.1 Repeat the exact focused coverage command from 1.1. Compare the affected code with the baseline and report the differences. Run `pnpm build` and `pnpm verify`. Make sure that the adapters can import the predicate and that the full coverage gate and native Bun suite pass.

## Workflow follow-up

- After the cookie-only spec lands on `main`, bring it into `next-major`. Reconcile `replay-header-allowlist` against the existing `response-replay` capability. Use a modified requirement for the narrower custom-header behavior. Replace the broader delta's absolute cookie ban with a ban on stored cookies only. Keep the existing custom-header behavior and assertions on `main`.
