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
 * @returns {() => {status: number, headers: Record<string, any>, body: Uint8Array}}
 *   Reads the record. Call it after the response finished.
 */
export function captureNodeResponse(res, getHeaders = () => res.getHeaders()) {
  const { writeHead, write, end } = res;
  /** @type {any} */
  let head;
  /** @type {Buffer[]} */
  const chunks = [];
  let isNested = false;
  let isEnded = false;

  // Node calls `writeHead` itself if the handler does not.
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
    const result = callAndRecord(end, args);
    isEnded = true;
    return result;
  };

  return () => ({ ...head, body: Buffer.concat(chunks) });
}
