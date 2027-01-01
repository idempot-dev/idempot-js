// Not run or published: `pnpm check:types` checks this file against the
// generated declarations.
import { RedisIdempotencyStore } from "@idempot/redis-store";

/** @type {import("@idempot/core").IdempotencyStore} */
const contract = new RedisIdempotencyStore({
  client: /** @type {any} */ (null)
});
// @ts-expect-error fails if the type becomes `any`, which accepts all stores
contract.unknownProperty;
