// Not run or published: `pnpm check:types` checks this file against the
// generated declarations.
import { BunSqlIdempotencyStore } from "@idempot/bun-sql-store";

const store = new BunSqlIdempotencyStore(":memory:", { lazy: true });
store.db.close();
// @ts-expect-error fails if the type becomes `any`, which hides a missing import
store.db.unknownProperty;

/** @type {import("@idempot/core").IdempotencyStore} */
const contract = store;
// @ts-expect-error fails if the type becomes `any`, which accepts all stores
contract.unknownProperty;

new BunSqlIdempotencyStore("mysql://app:pw@db/app", {
  allowPublicKeyRetrieval: true
});
new BunSqlIdempotencyStore("mysql://app:pw@db/app?sslmode=verify-full", {
  tls: { ca: "..." }
});
new BunSqlIdempotencyStore("mysql://app:pw@db/app", {
  // @ts-expect-error fails if the type becomes `any`, which hides a missing import
  tls: 1
});
