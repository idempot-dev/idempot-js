import CircuitBreaker from "opossum";
import { applyDefaults } from "./apply-defaults.js";
import { IdempotencyKeyExistsError } from "./errors.js";
import { toLoggable } from "./to-loggable.js";

/**
 * @typedef {import("./store/interface.js").IdempotencyStore} IdempotencyStore
 */

/**
 * @typedef {Object} ResilienceOptions
 * @property {number} [timeoutMs=500] - Limit for a full store operation. For a lookup, this includes all attempts and the delays between them
 * @property {number} [maxRetries=3] - Maximum number of lookup attempts, including the first. The values 0 and 1 both give one attempt
 * @property {number} [retryDelayMs=100] - Delay between lookup attempts
 * @property {number} [errorThresholdPercentage=50] - Percentage of failed store operations that opens the circuit
 * @property {number} [resetTimeoutMs=30000] - Time before the open circuit permits one store operation, to test for recovery
 * @property {number} [volumeThreshold=10] - Minimum number of store operations before the circuit can open
 */

/**
 * Counts and latencies in the current statistical window
 * @typedef {Object} CircuitStats
 * @property {number} fires
 * @property {number} successes
 * @property {number} failures
 * @property {number} timeouts
 * @property {number} rejects - Calls that the open circuit rejected
 * @property {number} fallbacks
 * @property {number} cacheHits
 * @property {number} cacheMisses
 * @property {number} coalesceCacheHits
 * @property {number} coalesceCacheMisses
 * @property {number} semaphoreRejections
 * @property {number} latencyMean - Milliseconds
 * @property {number[]} latencyTimes - Milliseconds
 * @property {Record<string, number>} percentiles - Latency in milliseconds, by percentile from "0" to "1"
 */

/**
 * @typedef {(event: "open" | "close" | "halfOpen", listener: () => void) => IdempotencyCircuit} CircuitListenerMethod
 */

/**
 * The members of the opossum circuit breaker that are public API. opossum
 * ships no type declarations.
 * @typedef {Object} IdempotencyCircuit
 * @property {boolean} opened - The circuit rejects all store operations
 * @property {boolean} closed - The circuit permits all store operations
 * @property {boolean} halfOpen - The circuit permits one store operation, to test for recovery
 * @property {{ stats: CircuitStats }} status - The statistical window. This is not the state of the circuit
 * @property {CircuitStats} stats - The same data as `status.stats`
 * @property {CircuitListenerMethod} on - Adds a listener for a change of state
 * @property {CircuitListenerMethod} once - Adds a listener that runs one time
 * @property {CircuitListenerMethod} off - Removes a listener
 */

/** @type {Required<ResilienceOptions>} */
export const DEFAULT_RESILIENCE_OPTIONS = {
  timeoutMs: 500,
  maxRetries: 3,
  retryDelayMs: 100,
  errorThresholdPercentage: 50,
  resetTimeoutMs: 30000,
  volumeThreshold: 10
};

/**
 * Identifies the cause of a failure, to find a repeated one. Some connection
 * errors have an empty message, and a store can reject with any value.
 * @param {any} error
 * @returns {string}
 */
const describeCause = (error) =>
  [error, error?.cause]
    .flatMap((value) => [value?.message ?? value, value?.code])
    .map(String)
    .join();

/**
 * Wrap store operations with resilience
 * @param {IdempotencyStore} store
 * @param {ResilienceOptions} [options]
 * @returns {{store: IdempotencyStore, circuit: IdempotencyCircuit}}
 */
export function withResilience(store, options = {}) {
  const opts = applyDefaults(DEFAULT_RESILIENCE_OPTIONS, options);

  const breakerOptions = {
    timeout: opts.timeoutMs,
    errorThresholdPercentage: opts.errorThresholdPercentage,
    resetTimeout: opts.resetTimeoutMs,
    volumeThreshold: opts.volumeThreshold,
    errorFilter: (error) => error instanceof IdempotencyKeyExistsError
  };

  /**
   * Runs the operation at least one time, and rejects with its last error.
   * @param {() => Promise<any>} operation
   * @param {() => boolean} isAbandoned - Tells that the caller no longer waits, so no new attempt starts
   * @returns {Promise<any>}
   */
  const withRetry = async (operation, isAbandoned) => {
    for (let attempt = 1; ; attempt++) {
      try {
        return await operation();
      } catch (error) {
        const canRetry =
          attempt < opts.maxRetries &&
          !(error instanceof IdempotencyKeyExistsError);
        if (canRetry) {
          await new Promise((r) => setTimeout(r, opts.retryDelayMs));
        }
        if (!canRetry || isAbandoned()) {
          throw error;
        }
      }
    }
  };

  const breaker = new CircuitBreaker(
    /**
     * @param {() => Promise<any>} operation
     * @returns {Promise<any>}
     */
    async (operation) => operation(),
    breakerOptions
  );

  /**
   * Makes a function that calls the store through the circuit breaker and logs
   * a failure, but not the same cause again before a successful call. Each
   * operation needs its own function: a lookup that succeeds must not cause
   * a new log entry for each failed startProcessing.
   * @param {string} name
   * @param {boolean} shouldRetry
   * @returns {(operation: () => Promise<any>) => Promise<any>}
   */
  const createLoggedCall = (name, shouldRetry) => {
    /** @type {string | undefined} */
    let loggedCause;

    /** @param {any} error */
    const logFailure = (error) => {
      const cause = describeCause(error);
      if (cause !== loggedCause) {
        loggedCause = cause;
        console.error(`Idempotency store ${name} failed:`, toLoggable(error));
      }
    };

    return async (operation) => {
      let reachedStore = false;
      let abandoned = false;
      /** @type {any} */
      let attemptError;
      const attempt = async () => {
        reachedStore = true;
        try {
          return await operation();
        } catch (error) {
          attemptError = error;
          throw error;
        }
      };

      try {
        const result = await breaker.fire(
          shouldRetry ? () => withRetry(attempt, () => abandoned) : attempt
        );
        loggedCause = undefined;
        return result;
      } catch (error) {
        // After a timeout, the circuit breaker does not stop the retry loop.
        abandoned = true;
        if (error instanceof IdempotencyKeyExistsError) {
          // The store works: it found the record of another request.
          loggedCause = undefined;
        } else if (reachedStore) {
          if (attemptError && error !== attemptError) {
            // The circuit breaker stopped the retries with its timeout error.
            error.cause = attemptError;
          }
          logFailure(error);
        }
        throw error;
      }
    };
  };

  const callLookup = createLoggedCall("lookup", true);
  const callStartProcessing = createLoggedCall("startProcessing", false);

  /**
   * In-flight single-flight registry: maps idempotency key to the in-progress
   * startProcessing promise. Concurrent same-key callers coalesce onto the
   * first attempt; later callers get IdempotencyKeyExistsError and take the
   * middleware's existing lost-race path (re-lookup -> 409/replay/422)
   * instead of issuing a doomed INSERT to the store.
   * @type {Map<string, Promise<void>>}
   */
  const inFlight = new Map();

  /** @type {IdempotencyStore} */
  const wrappedStore = {
    /**
     * @param {string} key
     * @param {string} fingerprint
     * @returns {Promise<{byKey: import("./store/interface.js").IdempotencyRecord | null, byFingerprint: import("./store/interface.js").IdempotencyRecord | null}>}
     */
    async lookup(key, fingerprint) {
      // Reads are safe to retry.
      return callLookup(() => store.lookup(key, fingerprint));
    },

    /**
     * @param {string} key
     * @param {string} fingerprint
     * @param {number} ttlMs
     * @returns {Promise<void>}
     */
    async startProcessing(key, fingerprint, ttlMs) {
      if (inFlight.has(key)) {
        throw new IdempotencyKeyExistsError(
          `startProcessing already in flight for this idempotency key`
        );
      }
      const attempt = callStartProcessing(() =>
        store.startProcessing(key, fingerprint, ttlMs)
      );
      inFlight.set(key, attempt);
      try {
        return await attempt;
      } finally {
        inFlight.delete(key);
      }
    },

    /**
     * @param {string} key
     * @param {{status: number, headers: Record<string, string>, body: string}} response
     * @returns {Promise<void>}
     */
    async complete(key, response) {
      // Writes are never retried: if the first attempt commits but the caller
      // never sees success, a retried write hits the unique constraint and
      // turns the indeterminate commit into a false 409 conflict (issue #185).
      // The adapters log a failure.
      return breaker.fire(() => store.complete(key, response));
    },

    async close() {
      return store.close();
    }
  };

  // The types of opossum 8 do not contain the coalesceCache counters.
  const circuit = /** @type {IdempotencyCircuit} */ (
    /** @type {unknown} */ (breaker)
  );

  return { store: wrappedStore, circuit };
}
