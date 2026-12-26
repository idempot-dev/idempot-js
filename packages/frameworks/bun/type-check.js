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

// @ts-expect-error unknown option
idempotency({ store, headerName: "X" });
// @ts-expect-error store is required
idempotency({});
// @ts-expect-error options are required
idempotency();
