// Not run or published: `pnpm check:types` checks this file against the
// generated declarations.
import { serve } from "bun";
import { idempotency } from "@idempot/bun-handler";

/** @type {import("@idempot/core").IdempotencyStore} */
const store = /** @type {any} */ (null);

const middleware = idempotency({ store, required: false, ttlMs: 1 });
middleware.circuit;
// @ts-expect-error fails if the return type becomes `any`, which hides a missing `circuit`
middleware.unknownProperty;

middleware(async (req) => Response.json(await req.json()));
serve({
  routes: {
    "/orders/:id": middleware(
      (
        /** @type {import("bun").BunRequest<"/orders/:id">} */ req,
        /** @type {import("bun").Server<undefined>} */ server
      ) => Response.json([req.params.id, server.requestIP(req)])
    )
  }
});
// @ts-expect-error the handler must return a response
middleware(() => "text");

idempotency({ store, scope: (req) => req.headers.get("x-user") ?? undefined });
// @ts-expect-error `scope` gets the type of the framework
idempotency({ store, scope: (req) => req.unknownProperty });

const tenantMiddleware = idempotency({
  store,
  scope: (/** @type {import("bun").BunRequest<"/:tenant/orders">} */ req) =>
    req.params.tenant
});
tenantMiddleware((req) => new Response(req.params.tenant));
tenantMiddleware((/** @type {Request} */ req) => new Response(req.url));
tenantMiddleware(
  // @ts-expect-error `scope` needs the parameters of a different route
  (/** @type {import("bun").BunRequest<"/orders/:id">} */ req) =>
    new Response(req.params.id)
);

// @ts-expect-error unknown option
idempotency({ store, headerName: "X" });
// @ts-expect-error store is required
idempotency({});
// @ts-expect-error options are required
idempotency();
