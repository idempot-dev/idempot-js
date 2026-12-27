import { IdempotencyKeyExistsError } from "@idempot/core";

/**
 * Shared key used by framework middleware race tests.
 */
export const RACE_KEY = "race-test-key-1234567890-abcdef";

/**
 * Creates a stub idempotency store that deterministically exercises the
 * middleware's catch-and-reroute path. Each `lookup()` misses until the request
 * reaches `startProcessing`; the lookups after that simulate the re-check after
 * a duplicate-key error.
 *
 * @param {Object} opts
 * @param {{status: string, fingerprint?: string, response?: any} | null} opts.secondLookup - record returned by the re-lookup (null = no record)
 * @param {Error | null} [opts.relookupError] - error thrown by the re-lookup
 * @returns {import("@idempot/core").IdempotencyStore}
 */
export function createRaceStubStore(opts) {
  let claimed = null;
  return {
    async lookup() {
      if (!claimed) {
        return { byKey: null, byFingerprint: null };
      }
      if (opts.relookupError) {
        throw opts.relookupError;
      }
      if (!opts.secondLookup) {
        return { byKey: null, byFingerprint: null };
      }
      const record = { ...claimed };
      if (opts.secondLookup.status === "complete") {
        record.status = "complete";
        record.response = opts.secondLookup.response;
      } else {
        record.status = "processing";
      }
      return { byKey: record, byFingerprint: null };
    },
    async startProcessing(key, fingerprint) {
      claimed = { key, fingerprint };
      throw new IdempotencyKeyExistsError("duplicate key");
    },
    async complete() {},
    async close() {}
  };
}
