import { test } from "tap";
import { IdempotencyClaimLostError } from "@idempot/core";
import {
  claimLostError,
  createClaim,
  missingRecordError
} from "@idempot/core/store-claim";

test("createClaim - holds the key for ttlMs without a lock", async (t) => {
  t.same(createClaim(1000, 500), { expiresAt: 1500 });
});

test("createClaim - holds the key for lockTtlMs with a lock", async (t) => {
  t.same(createClaim(1000, 500, { lockTtlMs: 20 }), { expiresAt: 1020 });
});

test("claimLostError - has the type that the middleware logs as a lost claim", async (t) => {
  const error = claimLostError("a-key");
  t.ok(error instanceof IdempotencyClaimLostError);
  t.equal(error.message, "Claim lost for key: a-key");
});

test("missingRecordError - is not a lost claim", async (t) => {
  const error = missingRecordError("a-key");
  t.notOk(error instanceof IdempotencyClaimLostError);
  t.equal(error.message, "No record found for key: a-key");
});
