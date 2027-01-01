import { test } from "tap";
import { IdempotencyClaimLostError } from "@idempot/core";
import {
  claimLostError,
  completionError,
  completionTimes,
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

test("completionTimes - the response of a claim is available for ttlMs from now", async (t) => {
  const claim = createClaim(1000, 500);
  t.same(completionTimes(1200, { claim, ttlMs: 500 }), {
    expiresAt: 1700,
    claimedAt: 1500
  });
});

test("completionTimes - the record keeps its time without a claim", async (t) => {
  t.same(completionTimes(1200), { expiresAt: null, claimedAt: null });
});

test("completionError - depends on the claim", async (t) => {
  const claimed = { claim: createClaim(1000, 500), ttlMs: 500 };
  t.same(completionError("a-key", claimed), claimLostError("a-key"));
  t.same(completionError("a-key"), missingRecordError("a-key"));
});
