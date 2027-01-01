// Not run or published: `pnpm check:types` checks this file against the
// generated declarations.
import { PostgresIdempotencyStore } from "@idempot/postgres-store";

/** @type {import("@idempot/core").IdempotencyStore} */
const contract = new PostgresIdempotencyStore();
// @ts-expect-error fails if the type becomes `any`, which accepts all stores
contract.unknownProperty;
