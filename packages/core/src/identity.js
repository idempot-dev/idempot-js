import { sha256 } from "./hash.js";

/**
 * Bumped if the scope inputs ever change meaning, so a stored token can never be
 * mistaken for one produced by a different rule.
 */
const SCOPE_VERSION = "scope:v1";

/** Matches a scheme at the start of an absolute URL, so `//host/path` is not one. */
const ABSOLUTE_URL = /^[a-z][a-z0-9+.-]*:\/\//i;

/**
 * The path and query as received, without scheme, host or port. Origin-form
 * targets are kept verbatim, so a client that sends `//host/path` cannot be
 * mistaken for `/path`, and dot segments stay as sent. Only an absolute URL is
 * parsed, because the adapters that expose one include the origin and a retry
 * can arrive through a proxy with a different host.
 * @param {string} url
 * @returns {string}
 */
function routeOf(url) {
  if (!ABSOLUTE_URL.test(url)) {
    return url;
  }
  try {
    const parsed = new URL(url);
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    // A target the parser rejects is still an operation of its own; keeping it
    // verbatim beats throwing inside middleware on a client-supplied value.
    return url;
  }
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
