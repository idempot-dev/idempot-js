import { FailureLog } from "./failure-log.js";

/** The limit for one table setup, which includes its connection attempt. */
export const SETUP_TIMEOUT_MS = 5000;

/**
 * The default limit for a connection attempt. A stalled attempt keeps its place
 * in the pool, so it must end before the setup does.
 */
export const CONNECT_TIMEOUT_MS = SETUP_TIMEOUT_MS - 1000;

/**
 * Merge the pool options of a store. A top-level option takes precedence over
 * the same option in `connection`, but not if it is undefined.
 * @param {object | undefined} connection
 * @param {object} topLevelOptions
 * @returns {Record<string, any>} a new object
 */
export function mergePoolOptions(connection, topLevelOptions) {
  return {
    ...connection,
    ...Object.fromEntries(
      Object.entries(topLevelOptions).filter(([, value]) => value !== undefined)
    )
  };
}

/** @type {WeakSet<object>} */
const reportedErrors = new WeakSet();

/**
 * Tells if a store already reported this error as a failure of its setup.
 * @param {any} error
 * @returns {boolean}
 */
export const isReportedSetupError = (error) => reportedErrors.has(error);

/**
 * Logs the failed setups of one store. The middleware does not log an error
 * again that this log got. This class is internal, as is `StoreSetup`.
 */
export class SetupFailureLog extends FailureLog {
  /**
   * Log a failure as `FailureLog` does, and mark the error as reported. This
   * also marks an error that is not logged because its cause repeats.
   * @param {any} error
   */
  report(error) {
    super.report(error);
    if (error instanceof Object) {
      reportedErrors.add(error);
    }
  }
}

/**
 * How a store gets and ends the connection of one setup.
 * @template C
 * @typedef {Object} SetupConnection
 * @property {() => Promise<C>} connect
 * @property {(connection?: C) => void} close - runs one time, when the work
 *   ends. Without a connection, the connection attempt did not finish.
 * @property {(connection: C) => void} closeLate - for a connection that
 *   arrives after the work ended
 */

/**
 * Runs the table setup of a store that uses a database server. This class is
 * internal: only the stores of idempot-js use it, and it can change in each
 * release.
 */
export class StoreSetup {
  /** @type {Array<number | string>} */
  #lockErrors;

  /** @type {Promise<void> | undefined} */
  #ready;

  /** @type {((error: Error) => void) | undefined} */
  #fail;

  #failureLog = new SetupFailureLog("Failed to set up the idempotency table:");

  #closed = false;

  /**
   * @param {Array<number | string>} lockErrors - the values of `errno` for
   *   which retryLocked() tries again
   */
  constructor(lockErrors) {
    this.#lockErrors = lockErrors;
  }

  /**
   * @returns {boolean} true after close()
   */
  get closed() {
    return this.#closed;
  }

  /**
   * Wait until the setup is done. All operations share one setup. After a
   * failure, the next operation starts a new one. This method logs the failure,
   * because an application can call a store without the middleware.
   * @param {() => Promise<void>} setup
   * @returns {Promise<void>}
   */
  ready(setup) {
    this.#ready ??= setup().catch((error) => {
      this.#ready = undefined;
      if (!this.#closed) {
        this.#failureLog.report(error);
      }
      throw error;
    });
    return this.#ready;
  }

  /**
   * Do work on a separate connection, for at most 5 seconds, and always end
   * that connection: a stalled query keeps it busy.
   * @template C, T
   * @param {() => SetupConnection<C>} open
   * @param {(connection: C, retryLocked: <R>(attempt: () => Promise<R>) => Promise<R>) => Promise<T>} work -
   *   retryLocked() runs an attempt again after a lock error, until the work
   *   ends
   * @returns {Promise<T>}
   */
  run(open, work) {
    return new Promise((resolve, reject) => {
      const { connect, close, closeLate } = open();
      /** @type {C | undefined} */
      let connection;
      /** @type {Error | undefined} */
      let lockError;
      let ended = false;

      /** @param {() => void} settle */
      const end = (settle) => {
        if (ended) {
          return;
        }
        ended = true;
        clearTimeout(timer);
        close(connection);
        settle();
      };
      /**
       * @param {Error} error
       * @returns {void}
       */
      const fail = (error) => end(() => reject(error));
      const timer = setTimeout(() => {
        const message = `The setup of the idempotency store did not finish in ${SETUP_TIMEOUT_MS} ms`;
        fail(new Error(message, { cause: lockError }));
      }, SETUP_TIMEOUT_MS);
      this.#fail = fail;

      const retryLocked = async (attempt) => {
        while (!ended) {
          try {
            return await attempt();
          } catch (error) {
            // Usually another instance creates the table now.
            if (!this.#lockErrors.includes(error?.errno)) {
              throw error;
            }
            lockError = error;
          }
        }
      };
      const start = async () => {
        const acquired = await connect();
        if (ended) {
          closeLate(acquired);
          return;
        }
        connection = acquired;
        const result = await work(connection, retryLocked);
        end(() => resolve(result));
      };
      start().catch(fail);
    });
  }

  /**
   * End the work in progress. The store must call this before it closes its
   * pool, because a stalled connection can block that.
   * @returns {void}
   */
  close() {
    this.#closed = true;
    this.#fail?.(new Error("The idempotency store is closed"));
  }
}
