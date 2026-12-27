const UNSAFE_MESSAGE = "A value that is not safe to log";

/**
 * @param {any} value
 * @returns {boolean}
 */
const isPrimitive = (value) =>
  value === null || (typeof value !== "object" && typeof value !== "function");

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
 * command, and for AUTH that is the password. Code can throw any value. A
 * primitive value is returned unchanged. If an object or a function has no
 * primitive message, or this function cannot read it, the copy has a fixed
 * message: a string of the value can contain secrets.
 * @param {any} error
 * @param {number} [maxCauses] - Limits the depth, because causes can be circular
 * @returns {any}
 */
export const toLoggable = (error, maxCauses = 3) => {
  if (isPrimitive(error)) {
    return error;
  }
  try {
    return copySafeFields(error, maxCauses);
  } catch {
    return new Error(UNSAFE_MESSAGE);
  }
};

/**
 * @param {any} error
 * @param {number} maxCauses
 * @returns {Error}
 */
function copySafeFields(error, maxCauses) {
  const original = error.message;
  const isSafe = isPrimitive(original ?? error);
  const message = isSafe ? String(original) : UNSAFE_MESSAGE;
  /** @type {Error & { code?: any, errno?: any }} */
  const copy = new Error(message);
  // The first line of a stack contains the message.
  copy.stack =
    isSafe && typeof error.stack === "string" ? error.stack : message;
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
