// Not run or published: `pnpm check:types` checks this file against the
// generated declarations.
import { BunSqlIdempotencyStore } from "@idempot/bun-sql-store";

const store = new BunSqlIdempotencyStore(":memory:", { lazy: true });
store.db.close();
// @ts-expect-error fails if the type becomes `any`, which hides a missing import
store.db.unknownProperty;
