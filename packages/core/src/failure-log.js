import { toLoggable } from "./to-loggable.js";

/**
 * Identifies the cause of a failure, to find a repeated one. Some connection
 * errors have an empty message, and a store can reject with any value.
 * @param {any} error - The result of `toLoggable`, which is safe to read
 * @returns {string}
 */
const describeCause = (error) =>
  [error, error?.cause]
    .flatMap((value) => [value?.message ?? value, value?.code])
    .map(String)
    .join();

/**
 * Logs the failures of one operation, for example of a store. It logs a cause that repeats
 * only once, and only the fields of an error that are safe to log.
 */
export class FailureLog {
  #message;

  /** @type {string | undefined} */
  #lastCause;

  /**
   * @param {string} message - The text before each error in the log
   */
  constructor(message) {
    this.#message = message;
  }

  /**
   * Log a failure, unless it has the same cause as the last one.
   * @param {any} error
   */
  report(error) {
    const loggable = toLoggable(error);
    const cause = describeCause(loggable);
    if (cause !== this.#lastCause) {
      this.#lastCause = cause;
      console.error(this.#message, loggable);
    }
  }

  /**
   * Log the next failure also if it has the same cause as the last one. Call
   * this after the operation succeeds.
   */
  reset() {
    this.#lastCause = undefined;
  }
}
