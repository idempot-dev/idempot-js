/**
 * Thin wrapper around a real idempotency store that simulates the lost-race
 * interleaving required to exercise the middleware's catch-and-reroute path
 * deterministically against a real driver:
 *
 *   - Each `lookup` before `startProcessing` misses, as if the loser checked
 *     before the winner's record was inserted. This routes the loser into
 *     `startProcessing`.
 *   - `startProcessing` delegates to the real store, so a pre-created winner
 *     record makes the real driver raise its duplicate-key constraint, which
 *     the store translates to `IdempotencyKeyExistsError`.
 *   - Subsequent `lookup`s delegate to the real store (the reroute re-lookup),
 *     unless `missRecheck` is set, in which case the re-lookup also resolves
 *     null to simulate the winner's record having expired (TTL) before the
 *     loser re-checked. The loser then gets a 409.
 *
 * All other store operations pass straight through to the underlying store.
 */

/**
 * @param {import("@idempot/core").IdempotencyStore} store
 * @param {{ missRecheck?: boolean }} [options]
 */
export function createLostRaceStore(store, { missRecheck = false } = {}) {
  let isClaimed = false;
  return {
    async lookup(key, fingerprint) {
      if (!isClaimed || missRecheck) {
        return { byKey: null, byFingerprint: null };
      }
      return store.lookup(key, fingerprint);
    },
    async startProcessing(...args) {
      isClaimed = true;
      return store.startProcessing(...args);
    },
    async complete(...args) {
      return store.complete(...args);
    },
    async close() {
      return store.close();
    }
  };
}
