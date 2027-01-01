// Not run or published: `pnpm check:types` checks this file against the
// generated declarations.
import { SqliteIdempotencyStore } from "@idempot/sqlite-store";

/** @type {import("@idempot/core").IdempotencyStore} */
const contract = new SqliteIdempotencyStore();
// @ts-expect-error fails if the type becomes `any`, which accepts all stores
contract.unknownProperty;
