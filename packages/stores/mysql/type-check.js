// Not run or published: `pnpm check:types` checks this file against the
// generated declarations.
import { MysqlIdempotencyStore } from "@idempot/mysql-store";

/** @type {import("@idempot/core").IdempotencyStore} */
const contract = new MysqlIdempotencyStore();
// @ts-expect-error fails if the type becomes `any`, which accepts all stores
contract.unknownProperty;
