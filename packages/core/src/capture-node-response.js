import { Buffer } from "node:buffer";

/**
 * Convert the headers argument of `writeHead` to an object. Node accepts an
 * object, a flat list of names and values, and a list of pairs.
 * @param {any[]} args - The arguments of `writeHead`
 * @returns {Record<string, any>}
 */
function headersOfWriteHead(args) {
  const headers = args.find((arg) => typeof arg === "object" && arg) ?? {};
  let entries = Object.entries(headers);
  if (Array.isArray(headers)) {
    const list = Array.isArray(headers[0]) ? headers.flat() : headers;
    entries = [];
    for (let i = 0; i < list.length; i += 2) {
      entries.push([list[i], list[i + 1]]);
    }
  }
  /** @type {Record<string, any>} */
  const result = {};
  for (const [name, value] of entries) {
    const key = name.toLowerCase();
    // A list can repeat a name, for example Link.
    result[key] = key in result ? [result[key], value].flat() : value;
  }
  return result;
}

/**
 * @typedef {{status: number, headers: Record<string, any>, body: Uint8Array}} CapturedResponse
 */

/**
 * After a disconnect, a write or a stream can fail, although the operation was
 * successful. The framework or the handler then ends the response with an
 * error, or without the rest of the body. If the request did not arrive in
 * full, the response can be the error of the body parser. Node always sets
 * `complete` for an aborted HTTP/2 request, so that case is not found.
 * @param {any} res - A response that ended after a disconnect
 * @param {CapturedResponse} response - The record of `res`
 * @returns {boolean}
 */
function isPossiblyBroken(res, { status, headers, body }) {
  return (
    status >= 500 ||
    body.length < Number(headers["content-length"]) ||
    res.req.complete === false
  );
}

/**
 * The socket closes first. Node sets `destroyed` of an HTTP/1 response later,
 * after a body parser or a failed write can already end the response. The
 * request always has the socket, but a pipelined response gets it only when it
 * is the next to send. An HTTP/2 response does not have `destroyed`, so only
 * the socket shows its state.
 * @param {any} res - An HTTP/1 or HTTP/2 response
 * @returns {boolean}
 */
function isClosed(res) {
  return res.destroyed || res.req.socket?.destroyed;
}

/**
 * Record the response that a handler writes to a Node `ServerResponse`.
 *
 * Middleware that wrapped the response earlier, such as `compression`, can
 * still change the headers and the body after this. The record has neither
 * change, so its headers describe its body. That middleware also processes a
 * replay.
 *
 * @param {import("node:http").ServerResponse} res
 * @param {() => Record<string, any>} [getHeaders] - Reads the headers that are
 *   set before `writeHead`
 * @param {(response: CapturedResponse) => void | Promise<void>} [onEnd] - Gets the record one
 *   time, when the handler ended the response. This does not depend on the
 *   client: if it disconnected, `finish` does not occur. If the disconnect
 *   possibly changed the response, `onEnd` is not called. That is a response
 *   with a 5xx status, with a body shorter than its `Content-Length`, or to a
 *   request that did not arrive in full. The function must not throw or
 *   reject.
 * @returns {() => CapturedResponse} Reads the record. Call it after the
 *   response ended.
 */
export function captureNodeResponse(
  res,
  getHeaders = () => res.getHeaders(),
  onEnd = () => {}
) {
  const { writeHead, write, end } = res;
  /** @type {any} */
  let head;
  /** @type {Buffer[]} */
  const chunks = [];
  let isNested = false;
  let isEnded = false;

  // Node calls `writeHead` itself if the handler does not, but it can skip the
  // call after the client disconnected.
  const readResponse = () => ({
    ...(head ?? { status: res.statusCode, headers: { ...getHeaders() } }),
    body: Buffer.concat(chunks)
  });

  res.writeHead = (/** @type {any[]} */ ...args) => {
    const [status, ...rest] = args;
    const headers = { ...getHeaders(), ...headersOfWriteHead(rest) };
    const result = Reflect.apply(writeHead, res, args);
    head = { status, headers };
    return result;
  };

  /**
   * @param {Function} method
   * @param {any[]} args
   * @returns {any} The result of the method
   */
  const callAndRecord = (method, args) => {
    // `end` can call `write` with the same chunk.
    if (isNested || isEnded) {
      return Reflect.apply(method, res, args);
    }

    // Record before the call: `end` can emit `finish` before it returns.
    // Copy the bytes: the caller can use the memory again.
    const [chunk, encoding] = args;
    const recorded = chunks.length;
    if (typeof chunk === "string") {
      chunks.push(
        Buffer.from(
          chunk,
          typeof encoding === "string" ? /** @type {any} */ (encoding) : "utf8"
        )
      );
    } else if (chunk instanceof Uint8Array) {
      chunks.push(Buffer.from(chunk));
    }

    isNested = true;
    let result;
    try {
      result = Reflect.apply(method, res, args);
    } catch (error) {
      isNested = false;
      chunks.length = recorded;
      throw error;
    }
    isNested = false;
    return result;
  };

  res.write = (/** @type {any[]} */ ...args) => callAndRecord(write, args);
  res.end = (/** @type {any[]} */ ...args) => {
    const isDisconnected = isClosed(res);
    const result = callAndRecord(end, args);
    if (!isEnded) {
      isEnded = true;
      const response = readResponse();
      if (!isDisconnected || !isPossiblyBroken(res, response)) {
        void onEnd(response);
      }
    }
    return result;
  };

  return readResponse;
}
