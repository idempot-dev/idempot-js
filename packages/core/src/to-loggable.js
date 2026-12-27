const UNREADABLE_MESSAGE = "A value that cannot become a string";

/**
 * An object is not safe to log: the log shows its content.
 * @param {any} value
 * @returns {boolean}
 */
const isTextOrNumber = (value) =>
  typeof value === "string" || typeof value === "number";

/**
 * Copies the fields of an error that are safe to log. A database client can add
 * others that contain secrets: ioredis adds the arguments of the failed
 * command, and for AUTH that is the password. Code can throw any object. If this
 * function cannot read one, or it cannot become a string, the copy has a fixed
 * message: the content can contain secrets.
 * @param {any} error
 * @param {number} [maxCauses] - Limits the depth, because causes can be circular
 * @returns {any}
 */
export const toLoggable = (error, maxCauses = 3) => {
  if (typeof error !== "object" || error === null) {
    return error;
  }
  try {
    return copySafeFields(error, maxCauses);
  } catch {
    return new Error(UNREADABLE_MESSAGE);
  }
};

/**
 * @param {any} error
 * @param {number} maxCauses
 * @returns {Error}
 */
function copySafeFields(error, maxCauses) {
  const message = String(error.message ?? error);
  /** @type {Error & { code?: any, errno?: any }} */
  const copy = new Error(message);
  copy.stack = typeof error.stack === "string" ? error.stack : message;
  if (isTextOrNumber(error.code)) {
    copy.code = error.code;
  }
  if (isTextOrNumber(error.errno)) {
    copy.errno = error.errno;
  }
  if (error.cause !== undefined && maxCauses > 0) {
    copy.cause = toLoggable(error.cause, maxCauses - 1);
  }
  return copy;
}
