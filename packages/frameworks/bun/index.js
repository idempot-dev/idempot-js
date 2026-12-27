/**
 * @typedef {import("@idempot/core").IdempotencyStore} IdempotencyStore
 * @typedef {import("@idempot/core").ResilienceOptions} ResilienceOptions
 * @typedef {import("@idempot/core").IdempotencyCircuit} IdempotencyCircuit
 */

/**
 * @template {Request} [Req=Request]
 * @typedef {import("@idempot/core").IdempotencyOptions<Req>} IdempotencyOptions
 */

import {
  captureWebResponse,
  createRequestFlow
} from "@idempot/core/request-flow";

/**
 * Create an idempotency wrapper for Bun `Request => Response` handlers.
 *
 * Returns a function that wraps a handler with idempotency enforcement.
 * The returned wrapper has a `circuit` property for circuit-breaker monitoring.
 *
 * The handler gets the request and all other arguments from Bun, for example the
 * server, without changes.
 *
 * If the handler throws or rejects, the error goes to Bun and is not saved.
 * Retries with the same key get a `409` until `lockTtlMs` ends, and the next
 * retry then runs the handler again. To save an error response for retries,
 * return it from the handler.
 *
 * @example
 * const withIdempotency = idempotency({ store });
 * Bun.serve({
 *   routes: {
 *     "/orders": withIdempotency(async (req) => Response.json({ id: "1" }, { status: 201 })),
 *   }
 * });
 *
 * @template {Request} [Req=Request]
 * @param {IdempotencyOptions<Req>} options - Idempotency options
 * @returns {(<Args extends [req: Req, ...rest: any[]]>(handler: (...args: Args) => Response | Promise<Response>) => (...args: Args) => Promise<Response>) & { circuit: IdempotencyCircuit }}
 */
export const idempotency = (options) => {
  const { begin, circuit } = createRequestFlow(options);

  /**
   * @template {[req: Req, ...rest: any[]]} Args
   * @param {(...args: Args) => Response | Promise<Response>} handler
   * @returns {(...args: Args) => Promise<Response>}
   */
  const wrap = (handler) => {
    const wrappedHandler = async (/** @type {Args} */ ...args) => {
      const [req] = args;
      const outcome = await begin({
        method: req.method,
        url: req.url,
        source: req,
        getHeader: (name) => req.headers.get(name) ?? undefined,
        // A clone, because the handler reads the body of the request itself.
        readBody: () => req.clone().arrayBuffer()
      });

      switch (outcome.kind) {
        case "pass":
          return handler(...args);
        case "problem": {
          const { status, headers, body } = outcome;
          return typeof body === "string"
            ? new Response(body, { status, headers })
            : Response.json(body, { status, headers });
        }
        case "replay": {
          const { status, headers, body } = outcome.response;
          return new Response(body, { status, headers });
        }
      }

      const response = await handler(...args);

      await outcome.complete(await captureWebResponse(response));

      return response;
    };

    return wrappedHandler;
  };

  wrap.circuit = circuit;

  return wrap;
};
