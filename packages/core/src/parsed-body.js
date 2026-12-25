/**
 * True if the client sent a body that no parser read. An HTTP/2 request without
 * a `Content-Length` does not show that it has a body, so that case is not
 * found.
 * @param {import("node:http").IncomingMessage} request
 * @param {string} text - The text of the body from the framework
 * @returns {boolean}
 */
function isUnread({ headers, readableDidRead }, text) {
  const hasBody =
    Number(headers["content-length"]) > 0 ||
    headers["transfer-encoding"] !== undefined;
  // Some hosts set the body without a read of the stream. Express 4 sets an
  // empty object if no parser accepts the content type.
  const isEmpty = text === "" || text === "{}";
  return hasBody && isEmpty && readableDidRead === false;
}

/**
 * Makes the function that gives the request flow the text of a body that the
 * framework parsed. If the client sent a body that no parser read, the text is
 * empty and all such requests get the same fingerprint. The function logs a
 * warning for the first one.
 * @param {string} docsUrl - The page that tells the user how to correct this
 * @returns {(request: import("node:http").IncomingMessage, body: unknown) => string}
 */
export function createParsedBodyReader(docsUrl) {
  let hasWarned = false;

  return (request, body) => {
    let text = "";
    if (body) {
      text = typeof body === "string" ? body : JSON.stringify(body);
    }
    if (!hasWarned && isUnread(request, text)) {
      hasWarned = true;
      console.warn(
        "The idempotency middleware cannot see the request body, because no " +
          "parser read it. Different bodies then get the same fingerprint, " +
          `and a client can get the response to a different request. See ${docsUrl}`,
        { contentType: request.headers["content-type"] }
      );
    }
    return text;
  };
}
