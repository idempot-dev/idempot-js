/**
 * @typedef {import("@idempot/core").IdempotencyStore} IdempotencyStore
 * @typedef {import("@idempot/core").ResilienceOptions} ResilienceOptions
 * @typedef {import("@idempot/core").IdempotencyCircuit} IdempotencyCircuit
 * @typedef {import("@idempot/core").IdempotencyOptions} IdempotencyOptions
 */

import { createRequestFlow } from "@idempot/core/request-flow";

/**
 * Create an idempotency wrapper for Bun `Request => Response` handlers.
 *
 * Returns a function that wraps a handler with idempotency enforcement.
 * The returned wrapper has a `circuit` property for circuit-breaker monitoring.
 *
 * The handler gets the request and all other arguments from Bun, for example the
 * server, without changes.
 *
 * @example
 * const withIdempotency = idempotency({ store });
 * Bun.serve({
 *   routes: {
 *     "/orders": withIdempotency(async (req) => Response.json({ id: "1" }, { status: 201 })),
 *   }
 * });
 *
 * @param {IdempotencyOptions & { store: IdempotencyStore }} options - Idempotency options
 * @returns {(<Args extends [req: Request, ...rest: any[]]>(handler: (...args: Args) => Response | Promise<Response>) => (...args: Args) => Promise<Response>) & { circuit: IdempotencyCircuit }}
 */
export const idempotency = (options) => {
  const { begin, circuit } = createRequestFlow(options);

  /**
   * @template {[req: Request, ...rest: any[]]} Args
   * @param {(...args: Args) => Response | Promise<Response>} handler
   * @returns {(...args: Args) => Promise<Response>}
   */
  const wrap = (handler) => {
    const wrappedHandler = async (/** @type {Args} */ ...args) => {
      const [req] = args;
      const outcome = await begin({
        method: req.method,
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

      await outcome.complete({
        status: response.status,
        headers: Object.fromEntries(response.headers.entries()),
        body: await response.clone().arrayBuffer()
      });

      return response;
    };

    return wrappedHandler;
  };

  wrap.circuit = circuit;

  return wrap;
};
