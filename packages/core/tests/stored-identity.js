import { generateFingerprint } from "../src/fingerprint.js";
import { identifyRequest } from "../src/request-identity.js";

/**
 * Make the key and the fingerprint that a store gets for a request.
 * @param {Object} request
 * @param {string} [request.method]
 * @param {string} request.url - The path and the query string
 * @param {string} [request.owner] - The result of `scope`
 * @param {string} request.key - The key that the client sends
 * @param {string | ArrayBuffer | Buffer} request.body
 * @returns {Promise<{recordKey: string, fingerprint: string}>}
 */
export async function storedIdentity({
  method = "POST",
  url,
  owner,
  key,
  body
}) {
  return identifyRequest({
    method,
    url,
    owner,
    key,
    bodyFingerprint: await generateFingerprint(body)
  });
}
