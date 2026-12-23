import { sha256 } from "./hash.js";

/**
 * Bumped if the scope inputs ever change meaning, so a stored token can never be
 * mistaken for one produced by a different rule.
 */
const SCOPE_VERSION = "scope:v1";

/**
 * The scheme and authority of an absolute URL. `//host/path` has no scheme, so it
 * does not match. The authority also ends at a backslash, as in the URL parser.
 */
const ORIGIN = /^[a-z][a-z0-9+.-]*:\/\/[^/\\?#]*/i;

/**
 * The path and query as received, without scheme, host or port. The origin is cut
 * from the string instead of parsed, because `URL` normalises the rest and an
 * absolute target would then differ from the same target in origin form.
 * @param {string} url
 * @returns {string}
 */
function routeOf(url) {
  const route = url.replace(ORIGIN, "");
  return route === url || route.startsWith("/") ? route : `/${route}`;
}

/**
 * Derive the scope a request belongs to: its method, its path and query, and the
 * principal that owns it when one is configured. A principal of `undefined`,
 * `null` or the empty string is treated as absent, so a principal source that
 * can return `''` produces the shared route-only scope rather than isolation.
 * Any other non-string principal throws, because joining it would collapse
 * distinct callers into one scope.
 * @param {{method: string, url: string, principal?: string | null}} request
 * @returns {Promise<string>} 256 bit hash as 64 lowercase hex characters
 */
export async function deriveScopeToken({ method, url, principal }) {
  if (typeof url !== "string") {
    throw new TypeError("url must be a string");
  }
  if (
    principal !== undefined &&
    principal !== null &&
    principal !== "" &&
    typeof principal !== "string"
  ) {
    throw new TypeError("principal must be a string, null or undefined");
  }
  // JSON encoding keeps field boundaries unambiguous when a value contains a newline.
  return sha256(
    JSON.stringify([
      SCOPE_VERSION,
      method.toUpperCase(),
      routeOf(url),
      principal || null
    ])
  );
}

/**
 * Combine the scope with the client's key, which is what the store holds as the
 * record key. The separator is a comma because `validateIdempotencyKey` rejects
 * it, so a client cannot send another scope's record key as its own key.
 * @param {string} scopeToken
 * @param {string} clientKey
 * @returns {string}
 */
export function buildRecordKey(scopeToken, clientKey) {
  return `${scopeToken},${clientKey}`;
}
