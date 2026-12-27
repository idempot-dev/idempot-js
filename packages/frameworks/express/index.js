/**
 * @typedef {import("@idempot/core").IdempotencyStore} IdempotencyStore
 * @typedef {import("@idempot/core").ResilienceOptions} ResilienceOptions
 * @typedef {import("@idempot/core").IdempotencyCircuit} IdempotencyCircuit
 * @typedef {import("@idempot/core").IdempotencyOptions<import("express").Request>} IdempotencyOptions
 */

import { captureNodeResponse } from "@idempot/core";
import {
  createParsedBodyReader,
  createRequestFlow
} from "@idempot/core/request-flow";

/**
 * Send a stored response. `res.set` and `res.send` can add a content type or a
 * charset that the original response did not have.
 * @param {import("express").Response} res - Express response
 * @param {import("@idempot/core/request-flow").CachedResponse} response
 */
function sendCachedResponse(res, { status, headers, body }) {
  res.status(status);
  for (const [name, value] of Object.entries(headers)) {
    res.setHeader(name, value);
  }
  res.end(body);
}

/**
 * Express middleware for idempotency
 * @param {IdempotencyOptions} options - Middleware options
 * @returns {((req: import("express").Request<any, any, any, any>, res: import("express").Response, next: import("express").NextFunction) => Promise<void>) & { circuit: IdempotencyCircuit }}
 */
export function idempotency(options) {
  const { begin, circuit } = createRequestFlow(options);
  const readParsedBody = createParsedBodyReader(
    "https://js.idempot.dev/frameworks/express#middleware-order"
  );

  const middleware = async (req, res, next) => {
    try {
      const answer = begin({
        method: req.method,
        // `req.url` does not have the prefix of a router.
        url: req.originalUrl,
        source: req,
        getHeader: (name) => req.headers[name],
        readBody: () => readParsedBody(req, req.body)
      });
      // An `await` lets the body flow before a later body parser can read it.
      const outcome = "kind" in answer ? answer : await answer;

      switch (outcome.kind) {
        case "problem": {
          const { status, headers, body } = outcome;
          res.status(status).set(headers);
          // `res.send` with an object calls `res.json`, which calls `res.send` again.
          // A middleware that wraps `res.send` then runs two times.
          if (typeof body === "string") {
            res.send(body);
          } else {
            res.json(body);
          }
          return;
        }
        case "replay":
          sendCachedResponse(res, outcome.response);
          return;
        case "run":
          captureNodeResponse(res, undefined, outcome.complete);
      }
    } catch (error) {
      // `next` reads some primitives as routing instructions, for example "route".
      next(
        error && typeof error === "object"
          ? error
          : new Error("The idempotency middleware failed", { cause: error })
      );
      return;
    }
    next();
  };

  middleware.circuit = circuit;

  return middleware;
}
