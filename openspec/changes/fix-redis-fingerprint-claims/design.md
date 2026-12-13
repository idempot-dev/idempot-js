# Design

## Context

In `packages/stores/redis/node-redis.js`, `startProcessing()` inspects the record claim result after the pipeline sends both writes. The fingerprint write has no condition. `lookup()` follows the index pointer and returns the decoded record without a fingerprint check. See [the proposal](proposal.md) and [the store contract](specs/redis-fingerprint-index/spec.md).

The Redis adapter and its test helpers match `origin/main` at `2fd51e5`. This plan does not depend on the scoped-identity work or the draft -09 proposal.

## Goals / Non-Goals

- Retain the single-winner claim and the distinction between contention and Redis command errors.
- Keep Redis key formats, serialized records, and the current TTL calculation.
- Leave `complete()`, other stores, and HTTP conflict policy unchanged.

## Decisions

1. **Claim and publish in one Redis script.** Call [`EVAL`](https://redis.io/docs/latest/commands/eval/) with two keys: `${this.prefix}${key}` and `fingerprint:${fingerprint}`. Pass the serialized record, the unprefixed record key, and `Math.ceil(ttlMs / 1000)` as non-key arguments. Let ioredis apply the client's `keyPrefix` to the two keys, not to the stored pointer. Use `SET … EX … NX` for the record. If Redis rejects the claim, return the string `exists` without a second write. Otherwise, write the index with `SET … EX` and the same TTL, then return the string `claimed`. Only `claimed` means success. Translate `exists` to `IdempotencyKeyExistsError`. Treat any other reply as an infrastructure error. Strings keep this contract independent of the client's `stringNumbers` setting.
2. **Check the fingerprint after the pointer lookup.** Keep the initial read pipeline and the independent `byKey` result. Return the referenced record as `byFingerprint` only when its fingerprint equals the lookup input. Do not delete missing or mismatched pointers on read. A concurrent writer can replace the entry after the read.
3. **Scope atomicity to one script execution.** A delayed reply does not cause a second write. A lost reply leaves the result unknown to the caller. The adapter does not retry `EVAL`, infer a claim result from a transport error, or change the client's options. [ioredis can resend unfulfilled commands on reconnect](https://github.com/redis/ioredis#auto-reconnect). If the first record has expired, a replay can claim that key again and replace the newer pointer. To disable that resend, configure the supplied client with `autoResendUnfulfilledCommands: false` and a finite `commandTimeout`. A timeout bounds the caller's wait. It does not undo a write Redis already applied or cancel a command in the [offline queue](https://github.com/redis/ioredis#offline-queue). If callers need commands to fail instead of entering the offline queue, configure the client with `enableOfflineQueue: false`.

[Redis runs the script atomically](https://redis.io/docs/latest/develop/programmability/eval-intro/). Separate writes let a delayed caller replace a live pointer after its own record expires. A read guard cannot restore that pointer. A `WATCH`/`MULTI` transaction is an alternative, but it adds connection isolation and retry handling.

## Risks / Trade-offs

- **Script permissions** → Document that the client needs `EVAL` and permission to run `SET` on both existing key patterns. Do not fall back to split writes on an error.
- **Key overlap** → The existing layout assumes that record keys cannot also be index keys. Document the constraint for custom prefixes. For example, `prefix: "fingerprint:"` makes a record such as `fingerprint:123` collide with the index for fingerprint `123`. Do not migrate keys or reject new classes of prefixes in the constructor.
- **Redis Cluster** → [Cluster requires multi-key operations to use one hash slot](https://redis.io/docs/latest/operate/oss_and_stack/management/scaling/). The existing formats do not guarantee this. Keep the documented standalone `Redis` client and do not claim Cluster support.
- **Index write fails after the claim** → Atomic execution prevents interleaving, not partial effects after a command error. Propagate the original error and leave the record to expire. Do not add a compensating delete.

## Migration plan

No key migration is required. Deployments with restricted ACLs must permit `EVAL` before they upgrade. Existing incorrect entries expire under their current TTL. The new read guard ignores them in the meantime. A rollback restores the old behavior.

The vendored draft -07 describes fingerprint use and enforcement in [`SPEC.md`](../../../SPEC.md), §§2.4, 2.6, and 2.7. This change corrects which record Redis reports as a match. It does not change library policy for genuine matches or add a draft compliance claim.
