import { toLoggable, toText } from "./to-loggable.js";

/**
 * Identifies the cause of a failure, to find a repeated one. Some connection
 * errors have an empty message, and a store can reject with any value.
 * @param {any} error
 * @returns {string}
 */
const describeCause = (error) =>
  [error, error?.cause]
    .flatMap((value) => [value?.message ?? value, value?.code])
    .map(toText)
    .join();

/**
 * Logs the failures of one operation of a store. It logs a cause that repeats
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
    const cause = describeCause(error);
    if (cause !== this.#lastCause) {
      this.#lastCause = cause;
      console.error(this.#message, toLoggable(error));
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
