/**
 * Reads the parts of a web `Response` that `complete` saves. The body of the
 * response stays readable, so the adapter can still send it. The body must not
 * be read before the call.
 * @param {Response} response
 * @returns {Promise<{status: number, headers: Record<string, string>, body: ArrayBuffer}>}
 */
export async function captureWebResponse(response) {
  return {
    status: response.status,
    headers: Object.fromEntries(response.headers),
    body: await response.clone().arrayBuffer()
  };
}
