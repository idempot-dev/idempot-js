# Proposal

## Why

A rejected Redis claim can change the fingerprint index and make a lookup for a different payload return the winning record. The middleware can then return a false cross-key `409` ([#293](https://github.com/idempot-dev/idempot-js/issues/293)).

## What Changes

- Publish the fingerprint entry in the same Redis operation as a successful record claim. Leave the index untouched on rejection.
- Return no `byFingerprint` match if the referenced record is missing or has a different fingerprint.
- Keep distinct keys with the same fingerprint eligible to claim independently when record keys and index keys do not overlap.
- Add real Redis regression tests for claim outcomes, expiry, lookup, and connection loss.

## Capabilities

### New Capabilities

- `redis-fingerprint-index`: Rules for publishing and resolving fingerprints in the Redis store.

### Modified Capabilities

## Impact

The change affects the Redis adapter, its documentation, and its tests. It does not change the public API, package dependencies, or Redis key formats. Middleware policy for genuine cross-key matches stays the same.

The Redis client needs permission to run `EVAL`. The change targets the documented `Redis` client and does not add Redis Cluster support. The adapter does not change the client's reconnect behavior.
