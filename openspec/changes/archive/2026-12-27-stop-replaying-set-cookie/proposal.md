# Proposal

## Why

All four framework adapters store `Set-Cookie` with the original response and send it again when they replay that response ([#261](https://github.com/idempot-dev/idempot-js/issues/261)). The maintained release needs to stop both behaviors without waiting for the broader header allowlist on `next-major`.

## What changes

- **BREAKING** for applications that rely on a stored cookie: exclude `Set-Cookie` from stored responses and from headers copied out of existing records. Match the name case-insensitively on both normal replay and replay after a lost race.
- Keep `Set-Cookie` on the original response and preserve cookies that other middleware sets for the current request. Leave the status, body, replay marker, and all other header behavior unchanged.
- Ship the cookie-only fix as an approved security patch on the maintained `1.x` line from `main`. Document the compatibility change in the release notes. Keep the broader allowlist and `replayHeaders` option on `next-major`. The cookie fix does not depend on key scoping.

## Capabilities

### New capabilities

- `response-replay`: control which stored response headers the adapters can replay. This change covers only `Set-Cookie` and defines library policy, not an IETF draft requirement.

### Modified capabilities

None.

## Impact

- Affects the shared replay code in `packages/core` and the Express, Fastify, Hono, and Bun adapters in `packages/frameworks`. The patch adds one core export for the adapters, `isSetCookieHeader`. It adds no public option and requires no store schema change.
- Updated instances ignore stored cookies. Old instances can still replay them from unexpired records. TTL expiry ends replay eligibility. The store can retain expired records until its cleanup removes them.
