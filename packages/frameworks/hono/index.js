/**
 * @typedef {import("@idempot/core").IdempotencyStore} IdempotencyStore
 * @typedef {import("@idempot/core").ResilienceOptions} ResilienceOptions
 * @typedef {import("@idempot/core").IdempotencyCircuit} IdempotencyCircuit
 * @typedef {import("@idempot/core").IdempotencyOptions} IdempotencyOptions
 */

import { createRequestFlow } from "@idempot/core/request-flow";

/**
 * Hono middleware for idempotency
 * @param {IdempotencyOptions & { store: IdempotencyStore }} options - Middleware options
 * @returns {((c: import("hono").Context, next: () => Promise<void>) => Promise<void>) & { circuit: IdempotencyCircuit }}
 */
export function idempotency(options) {
  const { begin, circuit } = createRequestFlow(options);

  const middleware = async (c, next) => {
    const outcome = await begin({
      method: c.req.method,
      getHeader: (name) => c.req.header(name),
      readBody: () => c.req.arrayBuffer()
    });

    switch (outcome.kind) {
      case "pass":
        await next();
        return;
      case "problem": {
        const { status, headers, body } = outcome;
        return typeof body === "string"
          ? c.body(body, status, headers)
          : c.json(body, status, headers);
      }
      case "replay": {
        const { status, headers, body } = outcome.response;
        return c.body(body, status, headers);
      }
    }

    await next();

    await outcome.complete({
      status: c.res.status,
      headers: Object.fromEntries(c.res.headers),
      body: await c.res.clone().arrayBuffer()
    });
  };

  middleware.circuit = circuit;

  return middleware;
}
