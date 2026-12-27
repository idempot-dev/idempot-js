// Not run or published: `pnpm check:types` checks this file against the
// generated declarations.
import { idempotency } from "@idempot/express-middleware";

/** @type {import("@idempot/core").IdempotencyStore} */
const store = /** @type {any} */ (null);

const middleware = idempotency({ store, required: false, ttlMs: 1 });
middleware.circuit;
// @ts-expect-error fails if the return type becomes `any`, which hides a missing `circuit`
middleware.unknownProperty;

idempotency({ store, scope: (req) => req.get("x-user") });
// @ts-expect-error `scope` gets the type of the framework
idempotency({ store, scope: (req) => req.unknownProperty });

const app = /** @type {import("express").Express} */ (
  /** @type {unknown} */ (null)
);
app.post("/orders/:id", middleware, (req) => {
  /** @type {string} */
  const id = req.params.id;
  return id;
});

// @ts-expect-error unknown option
idempotency({ store, headerName: "X" });
// @ts-expect-error store is required
idempotency({});
// @ts-expect-error options are required
idempotency();
