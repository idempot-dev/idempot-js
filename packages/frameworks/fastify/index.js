/**
 * @typedef {import("@idempot/core").IdempotencyRecord} IdempotencyRecord
 * @typedef {import("@idempot/core").IdempotencyStore} IdempotencyStore
 * @typedef {import("@idempot/core").ResilienceOptions} ResilienceOptions
 * @typedef {import("@idempot/core").IdempotencyCircuit} IdempotencyCircuit
 * @typedef {import("@idempot/core").IdempotencyOptions} IdempotencyOptions
 */

import { captureNodeResponse, toLoggable } from "@idempot/core";
import {
  createParsedBodyReader,
  createRequestFlow
} from "@idempot/core/request-flow";

/** The headers that describe the body of a response. */
const BODY_HEADERS = [
  "content-type",
  "content-encoding",
  "content-length",
  "transfer-encoding"
];

/**
 * Send a stored response.
 *
 * The stored body is the output of the `onSend` hooks. They run again on a
 * replay, because they can set headers such as cookies, but they must not
 * change the body a second time. So hold back what Fastify writes, and send
 * the stored body in its place. A record from an earlier version has the body
 * from before the hooks, so there the output of the hooks is the replay.
 * @param {import("fastify").FastifyReply} reply - Fastify reply
 * @param {import("@idempot/core/request-flow").CachedResponse} response
 * @returns {import("fastify").FastifyReply}
 */
function sendCachedResponse(reply, response) {
  const { status, headers, body, text, isSentBody } = response;
  reply.code(status).headers(headers);
  if (!isSentBody) {
    return reply.send(text);
  }

  const { raw, send } = reply;
  const { writeHead, write, end } = raw;
  /** @type {[any, any][]} */
  const heldWrites = [];
  let sendCalls = 0;

  // If a hook fails, for example because it cannot process its own output,
  // Fastify calls `send` again with the error.
  reply.send = (payload) => {
    sendCalls++;
    return send.call(reply, payload);
  };
  raw.writeHead = () => raw;
  raw.write = (/** @type {[any, any]} */ ...args) => {
    heldWrites.push(args);
    return true;
  };
  raw.end = (...args) => {
    Object.assign(raw, { writeHead, write, end });
    /** @type {Record<string, any>} */
    const replyHeaders = reply.getHeaders();
    // A hook that changes the status without an error replaces the replay.
    if (sendCalls === 1 && reply.statusCode !== status) {
      raw.writeHead(reply.statusCode, replyHeaders);
      for (const heldArgs of heldWrites) {
        raw.write(...heldArgs);
      }
      return raw.end(...args);
    }
    for (const name of BODY_HEADERS) {
      raw.removeHeader(name);
      delete replyHeaders[name];
      if (headers[name] !== undefined) {
        replyHeaders[name] = headers[name];
      }
    }
    raw.writeHead(status, replyHeaders);
    return raw.end(body);
  };

  // Hooks can expect a string, as they get for the first response.
  return reply.send(text ?? body);
}

/**
 * Copy an object without the cycle that `@fastify/multipart` makes. Find its
 * objects by their own properties. Do not look for the cycle through `fields`:
 * the body itself has one if the form has a field with that name.
 * @param {any} value
 * @returns {any}
 */
function withoutCycle(value) {
  if (typeof value.toBuffer === "function") {
    // The plugin already read the stream into a buffer in the same object.
    return { ...value, fields: undefined, file: value.file?.truncated };
  }
  const isField =
    typeof value.fieldname === "string" &&
    typeof value.fieldnameTruncated === "boolean" &&
    typeof value.valueTruncated === "boolean";
  return isField ? { ...value, fields: undefined } : value;
}

/**
 * Copy the body of a multipart request to a value that JSON can show.
 *
 * With `attachFieldsToBody: true`, the plugin puts its own objects in the body,
 * and a hook or a validator can move them to any depth.
 * @param {any} value
 * @returns {any}
 */
function toPlain(value) {
  // Buffers and dates have their own conversion to JSON.
  if (
    !value ||
    typeof value !== "object" ||
    typeof value.toJSON === "function"
  ) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(toPlain);
  }
  return Object.fromEntries(
    Object.entries(withoutCycle(value)).map(([name, item]) => [
      name,
      toPlain(item)
    ])
  );
}

/**
 * Fastify middleware for idempotency
 * @param {IdempotencyOptions & { store: IdempotencyStore }} options - Middleware options
 * @returns {((request: import("fastify").FastifyRequest, reply: import("fastify").FastifyReply) => Promise<void>) & { circuit: IdempotencyCircuit }}
 */
export function idempotency(options) {
  const { begin, circuit } = createRequestFlow(options);
  const readParsedBody = createParsedBodyReader(
    "https://js.idempot.dev/frameworks/fastify#hook-order"
  );

  const middleware = async (request, reply) => {
    const outcome = await begin({
      method: request.method,
      getHeader: (name) => request.headers[name],
      readBody: () =>
        readParsedBody(
          request.raw,
          request.isMultipart?.() ? toPlain(request.body) : request.body
        )
    });

    switch (outcome.kind) {
      case "problem":
        return reply
          .code(outcome.status)
          .headers(outcome.headers)
          .send(outcome.body);
      case "replay":
        return sendCachedResponse(reply, outcome.response);
      case "run":
        captureNodeResponse(
          reply.raw,
          () => reply.getHeaders(),
          (response) => {
            let headers;
            try {
              headers = Object.fromEntries(
                Object.entries(response.headers).map(([k, v]) => [k, String(v)])
              );
            } catch (error) {
              // An error that leaves this callback stops the process.
              console.error("Failed to cache response:", toLoggable(error));
              return;
            }
            return outcome.complete({ ...response, headers });
          }
        );
    }
  };

  middleware.circuit = circuit;
  return middleware;
}
