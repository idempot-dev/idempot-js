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
 * @example
 * const withIdempotency = idempotency({ store });
 * Bun.serve({
 *   routes: {
 *     "/orders": withIdempotency(async (req) => Response.json({ id: "1" }, { status: 201 })),
 *   }
 * });
 *
 * @param {IdempotencyOptions & { store: IdempotencyStore }} options - Idempotency options
 * @returns {((handler: (req: Request) => Response | Promise<Response>) => (req: Request) => Response | Promise<Response>) & { circuit: IdempotencyCircuit }}
 */
export const idempotency = (options) => {
  const { begin, circuit } = createRequestFlow(options);

  /**
   * @param {(req: Request) => Response | Promise<Response>} handler
   * @returns {(req: Request) => Response | Promise<Response>}
   */
  const wrap = (handler) => {
    const wrappedHandler = async (/** @type {Request} */ req) => {
      let bodyText = "";
      const outcome = await begin({
        method: req.method,
        getHeader: (name) => req.headers.get(name) ?? undefined,
        readBody: async () => {
          bodyText = await req.text();
          return bodyText;
        }
      });

      switch (outcome.kind) {
        case "pass":
          return handler(req);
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

      // Re-create the request so the handler can read the body again
      const replayedReq = new Request(req.url, {
        method: req.method,
        headers: req.headers,
        body: bodyText || undefined
      });

      const response = await handler(replayedReq);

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
