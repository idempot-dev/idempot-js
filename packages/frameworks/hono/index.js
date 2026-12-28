/**
 * @typedef {import("@idempot/core").IdempotencyStore} IdempotencyStore
 * @typedef {import("@idempot/core").ResilienceOptions} ResilienceOptions
 * @typedef {import("@idempot/core").IdempotencyCircuit} IdempotencyCircuit
 * @typedef {import("@idempot/core").IdempotencyOptions<import("hono").Context>} IdempotencyOptions
 */

import {
  captureWebResponse,
  createRequestFlow
} from "@idempot/core/request-flow";

/**
 * Hono middleware for idempotency
 * @param {IdempotencyOptions} options - Middleware options
 * @returns {((c: import("hono").Context, next: () => Promise<void>) => Promise<void>) & { circuit: IdempotencyCircuit }}
 */
export function idempotency(options) {
  const { begin, circuit } = createRequestFlow(options);

  const middleware = async (c, next) => {
    const outcome = await begin({
      method: c.req.method,
      url: c.req.url,
      source: c,
      getHeader: (name) => c.req.header(name),
      // app.mount() passes on c.req.raw, so its body must stay unread. If an
      // earlier middleware used it, only c.req still has the bytes.
      readBody: () =>
        c.req.raw.bodyUsed
          ? c.req.arrayBuffer()
          : c.req.raw.clone().arrayBuffer()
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

    await outcome.complete(await captureWebResponse(c.res));
  };

  middleware.circuit = circuit;

  return middleware;
}
