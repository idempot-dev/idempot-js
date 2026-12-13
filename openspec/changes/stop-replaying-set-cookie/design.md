# Design

## Context

See the [proposal](proposal.md) for the release split and the [spec](specs/response-replay/spec.md) for the behavior contract. The target is `main`, where all four adapters pass their response headers to `store.complete()`. Normal replay and replay after a claim conflict both use `prepareCachedResponse()` in `packages/core/src/validation.js`.

## Goals and non-goals

- Use one case-insensitive header check at both boundaries. Keep each adapter's existing treatment of other header names and values.
- Keep filtering separate from live response handling, record lookup, and store serialization. Do not change the stored record shape or add a store migration.

## Decisions

### Filter before both storage and replay

Use one `isSetCookieHeader` predicate in core. Compare only the header name, so the result does not depend on whether the value is a string or an array. Export the predicate through the public core entry point for the adapters. List it as an added export in the core release notes.

Apply the predicate to the captured entries before `store.complete()`. Do not change the live response or mutate a framework's header object.

| Adapter | Capture point                                                                                                                        |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Express | Read `res.getHeaders()` in the `finish` listener. Exclude cookie entries before constructing the stored map.                         |
| Fastify | Read `reply.getHeaders()` in the `reply.then()` callback. Exclude cookie entries before the existing conversion to strings.          |
| Hono    | Filter `c.res.headers.entries()` when the adapter constructs the stored response after `next()`.                                     |
| Bun     | Skip cookie entries in the `response.headers.forEach()` callback that builds the stored map. Return the original response as before. |

Use the same predicate in `prepareCachedResponse()` to copy the stored headers without `Set-Cookie`. Add the replay marker as before. Leave the input record intact and let the adapter apply the filtered map to the current response. Do not remove any header from the response itself.

Capture alone leaves old records replayable. Replay alone allows new records to contain cookies. Filtering inside the stores would require separate changes per backend and would miss custom stores. The adapter capture points and shared replay helper cover both boundaries without those changes.

### Test the two boundaries independently

Assert each original cookie value through a response interface that preserves repeated header fields. Do not use a plain object made from header entries for that assertion. Inspect the response passed to `complete()` separately. For Express and Fastify, wait for the store call instead of using a timer.

Seed a completed record to test replay without the capture filter. Use the existing race store stub for replay after a claim conflict. Where middleware can set headers on a replay, set a distinct cookie for the current request in both seeded cases. In Hono, set it in middleware before the replay constructs the response with `c.body()`. Make sure that the replay contains only the current request's cookies and retains the other expected response fields.

Keep the TAP tests for all four adapters. Add capture and seeded replay cases under `tests/runtime/bun/` so `pnpm test:bun` exercises the native `Headers` implementation.

## Risks and trade-offs

- Old instances can still write and replay stored cookies. Deploy the updated adapters across all instances that share a store.
- TTL expiry ends replay eligibility. It does not guarantee deletion. If an operator needs to erase old cookies, use the backend's cleanup process. Removing an unexpired record also removes duplicate detection for that key.
- Callers that expect a retry to resend a cookie lose that behavior. State this change in the release notes, including that the original response and cookies set for the current request remain unchanged.

## Migration plan

Release core and all four adapters together from `main` as an approved `1.x` security patch. Squash-merge the PR as one `fix` commit that touches each of those packages. Do not use `!`, a `BREAKING CHANGE` footer, or a release-excluded scope. The release notes must still state the compatibility change.

Rehearse the squash on `main` in an isolated clone with the current release tags. Create a local bare remote from the rehearsal clone after the squash. In the rehearsal clone only, point `repositoryUrl` at that remote and keep only the [commit analyzer](../../../release.config.cjs) plugin. Keep its release rules and the [workflow's](../../../.github/workflows/release.yml) package selection unchanged. Run `NPM_CONFIG_NPMCLIENT=pnpm pnpm exec multi-semantic-release --dry-run`. Make sure that core and all four adapters get patch versions. Record any other packages selected by dependency updates.

The dry run does not prepare package manifests. In the clone only, set the package versions to the release preview values. Use `pnpm pack` for each adapter and inspect `package/package.json` inside each tarball. Make sure that all four dependency declarations require a core version with the fix. This check covers the packed dependencies, not publish credentials.

An old adapter that loads updated core gets the replay filter, but still stores cookies. The release requires no record conversion. A rollback to old packages restores the paths that store and replay cookies. If rollback is necessary, prefer a release that keeps the cookie filters.

### Bring the fix into next-major

When the fix moves to `next-major`, keep one `response-replay` capability. Base the broader delta on the cookie-only spec after it lands on `main`. Replace the requirement to preserve other headers with the allowlist contract. Revise the broader delta's absolute cookie ban to cover only stored cookies. The `main` tests still expect custom headers to replay.
