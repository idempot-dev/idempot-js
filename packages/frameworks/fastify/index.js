/**
 * @typedef {import("@idempot/core").IdempotencyRecord} IdempotencyRecord
 * @typedef {import("@idempot/core").IdempotencyStore} IdempotencyStore
 * @typedef {import("@idempot/core").ResilienceOptions} ResilienceOptions
 * @typedef {import("@idempot/core").IdempotencyCircuit} IdempotencyCircuit
 * @typedef {import("@idempot/core").IdempotencyOptions} IdempotencyOptions
 */

import { randomUUID } from "node:crypto";
import {
  generateFingerprint,
  validateExcludeFields,
  validateIdempotencyKey,
  validateIdempotencyOptions,
  checkLookupConflicts,
  reconcileLookup,
  shouldProcessRequest,
  getCachedResponse,
  prepareStoredResponse,
  prepareCachedResponse,
  captureNodeResponse,
  withResilience,
  applyDefaults,
  toLoggable,
  defaultOptions,
  conflictErrorResponse,
  keyValidationErrorResponse,
  missingKeyResponse,
  storeUnavailableResponse,
  selectResponseFormat,
  formatAsMarkdown,
  IdempotencyKeyExistsError,
  IDEMPOTENCY_KEY_PROCESSING_MESSAGE
} from "@idempot/core";

const HEADER_NAME = "idempotency-key";

/** The headers that describe the body of a response. */
const BODY_HEADERS = [
  "content-type",
  "content-encoding",
  "content-length",
  "transfer-encoding"
];

/**
 * Send error response in appropriate format based on Accept header
 * @param {import("fastify").FastifyReply} reply - Fastify reply
 * @param {number} status - HTTP status code
 * @param {Object} problem - RFC 9457 problem details
 * @returns {import("fastify").FastifyReply}
 */
function sendErrorResponse(reply, status, problem) {
  const acceptHeader = reply.request.headers["accept"] || "";
  const format = selectResponseFormat(acceptHeader);

  if (format === "text/markdown") {
    return reply
      .code(status)
      .header("Content-Type", "text/markdown; charset=utf-8")
      .send(formatAsMarkdown(problem));
  } else {
    const contentType =
      format === "application/problem+json"
        ? "application/problem+json"
        : "application/json";

    return reply
      .code(status)
      .header("Content-Type", `${contentType}; charset=utf-8`)
      .send(problem);
  }
}

/**
 * Generate unique instance identifier
 * @returns {string} URI in the format urn:uuid:<uuid>
 */
function generateInstanceId() {
  return `urn:uuid:${randomUUID()}`;
}

/**
 * Send a stored response.
 *
 * The stored body is the output of the `onSend` hooks. They run again on a
 * replay, because they can set headers such as cookies, but they must not
 * change the body a second time. So hold back what Fastify writes, and send
 * the stored body in its place. A record from an earlier version has the body
 * from before the hooks, so there the output of the hooks is the replay.
 * @param {import("fastify").FastifyReply} reply - Fastify reply
 * @param {Object} cached - Response from the store
 * @returns {import("fastify").FastifyReply}
 */
function sendCachedResponse(reply, cached) {
  const { status, headers, body, text, isSentBody } =
    prepareCachedResponse(cached);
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
 * Fastify middleware for idempotency
 * @param {IdempotencyOptions & { store: IdempotencyStore }} options - Middleware options
 * @returns {((request: import("fastify").FastifyRequest, reply: import("fastify").FastifyReply) => Promise<void>) & { circuit: IdempotencyCircuit }}
 */
export function idempotency(options) {
  const opts = applyDefaults(defaultOptions, options);
  if (!opts.store) {
    throw new Error(
      "IdempotencyStore must be provided. " +
        "Use SqliteIdempotencyStore({ path: ':memory:' }) for development"
    );
  }
  validateExcludeFields(opts.excludeFields);
  validateIdempotencyOptions(opts);
  const store = opts.store;
  const { minKeyLength, maxKeyLength } = opts;
  const { store: resilientStore, circuit } = withResilience(
    store,
    opts.resilience
  );

  const middleware = async (request, reply) => {
    const method = request.method;
    if (!shouldProcessRequest(method)) {
      return;
    }

    const key = /** @type {string} */ (request.headers[HEADER_NAME]);
    const instanceId = generateInstanceId();

    if (key === undefined) {
      if (opts.required) {
        const problem = missingKeyResponse({
          status: 400,
          instance: instanceId
        });
        return sendErrorResponse(reply, 400, problem);
      }
      return;
    }

    const keyValidation = validateIdempotencyKey(key, {
      minKeyLength,
      maxKeyLength
    });
    if (!keyValidation.valid) {
      const problem = keyValidationErrorResponse(
        /** @type {string} */ (keyValidation.error),
        {
          status: 400,
          instance: instanceId,
          idempotencyKey: key
        }
      );
      return sendErrorResponse(reply, 400, problem);
    }

    const bodyText = request.body
      ? typeof request.body === "string"
        ? request.body
        : JSON.stringify(request.body)
      : "";
    const fingerprint = await generateFingerprint(bodyText, opts.excludeFields);

    let lookup;
    try {
      lookup = reconcileLookup(
        await resilientStore.lookup(key, fingerprint),
        key
      );
    } catch {
      const problem = storeUnavailableResponse({
        status: 503,
        instance: instanceId
      });
      return sendErrorResponse(reply, 503, problem);
    }

    const conflict = checkLookupConflicts(lookup, key, fingerprint);
    if (conflict.conflict) {
      const problem = conflictErrorResponse(
        /** @type {number} */ (conflict.status),
        /** @type {string} */ (conflict.error),
        {
          instance: instanceId,
          idempotencyKey: key
        }
      );
      return sendErrorResponse(
        reply,
        /** @type {number} */ (conflict.status),
        problem
      );
    }

    const cached = getCachedResponse(lookup);
    if (cached) {
      return sendCachedResponse(reply, cached);
    }

    try {
      await resilientStore.startProcessing(key, fingerprint, opts.ttlMs);
    } catch (error) {
      if (error instanceof IdempotencyKeyExistsError) {
        let recheck;
        try {
          recheck = reconcileLookup(
            await resilientStore.lookup(key, fingerprint),
            key
          );
        } catch {
          const problem = storeUnavailableResponse({
            status: 503,
            instance: instanceId
          });
          return sendErrorResponse(reply, 503, problem);
        }

        const recheckConflict = checkLookupConflicts(recheck, key, fingerprint);
        if (recheckConflict.conflict) {
          const problem = conflictErrorResponse(
            /** @type {number} */ (recheckConflict.status),
            /** @type {string} */ (recheckConflict.error),
            {
              instance: instanceId,
              idempotencyKey: key
            }
          );
          return sendErrorResponse(
            reply,
            /** @type {number} */ (recheckConflict.status),
            problem
          );
        }

        const cached = getCachedResponse(recheck);
        if (cached) {
          return sendCachedResponse(reply, cached);
        }

        if (recheck.byKey) {
          console.warn("The idempotency record cannot be replayed:", {
            key,
            status: recheck.byKey.status,
            instance: instanceId
          });
        }

        // No replayable record (it may have expired, or it is damaged): per
        // KTD2 the loser still gets a 409 conflict and the client retries.
        const problem = conflictErrorResponse(
          409,
          IDEMPOTENCY_KEY_PROCESSING_MESSAGE,
          {
            instance: instanceId,
            idempotencyKey: key
          }
        );
        return sendErrorResponse(reply, 409, problem);
      }

      const problem = storeUnavailableResponse({
        status: 503,
        instance: instanceId
      });
      return sendErrorResponse(reply, 503, problem);
    }

    const readResponse = captureNodeResponse(reply.raw, () =>
      reply.getHeaders()
    );

    let isSaved = false;
    const saveResponse = async () => {
      // An interrupted response closes without an end: do not save a part.
      if (isSaved || !reply.raw.writableEnded) {
        return;
      }
      isSaved = true;
      try {
        const response = readResponse();
        await resilientStore.complete(
          key,
          prepareStoredResponse({
            ...response,
            headers: Object.fromEntries(
              Object.entries(response.headers).map(([k, v]) => [k, String(v)])
            )
          })
        );
      } catch (err) {
        console.error("Failed to cache response:", toLoggable(err));
      }
    };
    reply.raw.once("finish", saveResponse);
    // Without `finish`, the client disconnected before it had all the bytes.
    reply.raw.once("close", saveResponse);
  };

  middleware.circuit = circuit;
  return middleware;
}
