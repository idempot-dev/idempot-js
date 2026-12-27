// Not run or published: `pnpm check:types` checks this file against the
// generated declarations.
import { idempotency } from "@idempot/hono-middleware";

/** @type {import("@idempot/core").IdempotencyStore} */
const store = /** @type {any} */ (null);

const middleware = idempotency({ store, required: false, ttlMs: 1 });
middleware.circuit;
// @ts-expect-error fails if the return type becomes `any`, which hides a missing `circuit`
middleware.unknownProperty;

idempotency({ store, errorFormatter: (problem) => ({ code: problem.status }) });
// @ts-expect-error the formatter gets the type of the problem
idempotency({ store, errorFormatter: (problem) => problem.unknownField });

// A store from before `lockTtlMs` returns no claim.
/** @type {(key: string, fingerprint: string, ttlMs: number) => Promise<void>} */
const startProcessing = async () => {};
idempotency({ store: { ...store, startProcessing }, lockTtlMs: 1 });

idempotency({ store, scope: (c) => c.req.header("x-user") });
// @ts-expect-error `scope` gets the type of the framework
idempotency({ store, scope: (c) => c.unknownProperty });

// @ts-expect-error unknown option
idempotency({ store, headerName: "X" });
// @ts-expect-error store is required
idempotency({});
// @ts-expect-error options are required
idempotency();
