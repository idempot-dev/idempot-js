import { createHash } from "node:crypto";
import { isPromise } from "node:util/types";

/** The scheme and the authority of an absolute URL. `//host/path` has no scheme. */
const ORIGIN = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i;

/**
 * Hashes the values to 64 characters. Before version 2.0.4 of the MySQL store,
 * its guide gave the column of the fingerprint this length.
 * JSON keeps the borders between the values. The hash is cryptographic, because
 * a client controls some of the values, and a collision gives it the response of
 * another client. Because of the comma, the result is not a valid client key, so
 * a client cannot name a record. The prefix changes if the values change.
 * @param {(string | null)[]} values
 * @returns {string}
 */
function hash(values) {
  const digest = createHash("sha256").update(JSON.stringify(values));
  return `v2,${digest.digest("hex").slice(0, 61)}`;
}

/**
 * Splits a URL without a parser, because a parser normalizes the path.
 * @param {string} url
 * @returns {{path: string, query: string}} `query` starts with `?`, or is empty
 */
function splitUrl(url) {
  const target = url.replace(ORIGIN, "");
  const queryStart = target.indexOf("?");
  const pathEnd = queryStart === -1 ? target.length : queryStart;
  return {
    path: target.slice(0, pathEnd) || "/",
    query: target.slice(pathEnd)
  };
}

/**
 * Calls the option `scope` to find who owns the key of a request.
 *
 * A value that is not valid throws. If it had no effect, its request would share
 * records with all other requests without an owner.
 * @param {(source: any) => any} scope
 * @param {unknown} source - The request of the framework
 * @returns {string | undefined} `undefined` if the request has no owner
 * @throws {unknown} The error of `scope`, or a `TypeError` for its result
 */
export function findOwner(scope, source) {
  const owner = scope(source);
  if (owner === undefined || (typeof owner === "string" && owner !== "")) {
    return owner;
  }
  if (Number.isSafeInteger(owner)) {
    return String(owner);
  }
  if (isPromise(owner)) {
    owner.catch(() => {});
  }
  if (typeof owner?.then === "function") {
    // Do not call `then`: it starts the query of some database libraries.
    throw new TypeError("scope must not be async");
  }
  throw new TypeError(
    "scope must return a string that is not empty, a safe integer or undefined"
  );
}

/**
 * Gives the two values that identify a request in a store.
 *
 * Requests with the same method, path, owner and key have the same record key.
 * Requests with the same method, path, owner, query string and body have the
 * same fingerprint. The origin of the URL has no effect.
 *
 * Stored records contain these values. After a change, a retry of a request
 * from before the change runs the handler again.
 * @param {Object} request
 * @param {string} request.method - In upper case
 * @param {string} request.url - As received, with or without an origin
 * @param {string | undefined} request.owner - From the option `scope`
 * @param {string} request.key - The key of the client
 * @param {string} request.bodyFingerprint - From `generateFingerprint`
 * @returns {{recordKey: string, fingerprint: string}}
 */
export function identifyRequest({ method, url, owner, key, bodyFingerprint }) {
  const { path, query } = splitUrl(url);
  const scope = [method, path, owner ?? null];
  return {
    recordKey: hash([...scope, key]),
    fingerprint: hash([...scope, query, bodyFingerprint])
  };
}
