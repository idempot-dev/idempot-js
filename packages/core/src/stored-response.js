import { Buffer, isUtf8 } from "node:buffer";

/**
 * @typedef {import("./store/interface.js").StoredResponse} StoredResponse
 */

/**
 * The response that the handler sent.
 * @typedef {{status: number, headers: Record<string, any>, body: ArrayBuffer | Uint8Array}} SentResponse
 */

/**
 * Has the encoding of the stored body: `utf8` or `base64`. Every record has
 * it, except records from versions that did not store the bytes that were sent.
 * Internal: it never reaches a client.
 */
const BODY_ENCODING_HEADER = "x-idempotent-body-encoding";

/** A response with one of these statuses cannot have a body. */
const NULL_BODY_STATUSES = new Set([204, 205, 304]);

/**
 * Tells if a header is `Set-Cookie`, in upper or lower case. That header is not
 * stored and not replayed.
 * @param {string} name
 * @returns {boolean}
 */
export function isSetCookieHeader(name) {
  return name.toLowerCase() === "set-cookie";
}

/**
 * Convert a response to the shape that a store saves. The body stays readable
 * text if a store can save it as text, and becomes base64 if not. PostgreSQL
 * cannot save a NUL character in a TEXT column. Each header value becomes a
 * string. From Node, a value can be a number, or an array for a repeated header:
 * the values of an array are joined with `", "`.
 * @param {SentResponse} response
 * @returns {StoredResponse}
 * @throws {TypeError} if a header value cannot become a string
 */
export function prepareStoredResponse({ status, headers, body }) {
  const storedHeaders = Object.fromEntries(
    Object.entries(headers)
      .filter(
        ([name]) =>
          !isSetCookieHeader(name) &&
          name.toLowerCase() !== BODY_ENCODING_HEADER
      )
      .map(([name, value]) => [
        name,
        Array.isArray(value) ? value.join(", ") : String(value)
      ])
  );
  const bytes = Buffer.from(/** @type {Uint8Array} */ (body));
  const encoding = isUtf8(bytes) && !bytes.includes(0) ? "utf8" : "base64";
  storedHeaders[BODY_ENCODING_HEADER] = encoding;
  return { status, headers: storedHeaders, body: bytes.toString(encoding) };
}

/**
 * @typedef {Object} CachedResponse
 * @property {number} status
 * @property {Record<string, string>} headers
 * @property {Uint8Array<ArrayBuffer> | null} body - Null if the status does not
 *   allow a body
 * @property {string} [text] - The body as a string, if the store has it as text
 * @property {boolean} isSentBody - True if the body has the bytes that were
 *   sent. False for a record from an earlier version.
 */

/**
 * Convert a stored response to the response to replay. It adds the header
 * `x-idempotent-replayed`. It also accepts a record from an earlier version,
 * which can have a wrong length, a `Set-Cookie` header or no body.
 * @param {{status: number, headers?: Record<string, any>, body?: string | null}} cached
 * @returns {CachedResponse}
 */
export function prepareCachedResponse(cached) {
  const { [BODY_ENCODING_HEADER]: encoding, ...stored } = cached.headers || {};
  const headers = Object.fromEntries(
    Object.entries(stored).filter(([name]) => !isSetCookieHeader(name))
  );
  if (encoding === undefined) {
    // Earlier versions could store the length of a different body.
    delete headers["content-length"];
    delete headers["transfer-encoding"];
  }
  headers["x-idempotent-replayed"] = "true";
  // Earlier versions could store a response without a body.
  const storedBody = cached.body ?? "";
  const isBase64 = encoding === "base64";
  return {
    status: cached.status,
    headers,
    body: NULL_BODY_STATUSES.has(cached.status)
      ? null
      : Buffer.from(storedBody, isBase64 ? "base64" : "utf8"),
    text: isBase64 ? undefined : storedBody,
    isSentBody: encoding !== undefined
  };
}
