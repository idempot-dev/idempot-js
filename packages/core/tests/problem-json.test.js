import { test } from "tap";
import {
  conflictErrorResponse,
  keyValidationErrorResponse,
  missingKeyResponse,
  storeUnavailableResponse
} from "../src/problem-json.js";

test("missingKeyResponse - include RFC 9457 fields", (t) => {
  const result = missingKeyResponse({
    status: 400,
    instance: "urn:uuid:test-123"
  });

  t.equal(result.status, 400);
  t.equal(result.instance, "urn:uuid:test-123");
  t.equal(result.retryable, false);
  t.ok(result.type.includes("section-2.1"));
  t.end();
});

test("keyValidationErrorResponse - include idempotency_key when provided", (t) => {
  const result = keyValidationErrorResponse("Key too short", {
    status: 400,
    instance: "urn:uuid:test-456",
    idempotencyKey: "short"
  });

  t.equal(result.idempotency_key, "short");
  t.equal(result.retryable, false);
  t.end();
});

test("conflictErrorResponse - mark concurrent requests as retryable", (t) => {
  const result = conflictErrorResponse(
    409,
    "A request with this idempotency key is already being processed",
    { instance: "urn:uuid:test-789" }
  );

  t.equal(result.retryable, true);
  t.equal(result.status, 409);
  t.end();
});

test("conflictErrorResponse - mark fingerprint conflict as not retryable", (t) => {
  const result = conflictErrorResponse(
    409,
    "This request was already processed with a different idempotency key",
    { instance: "urn:uuid:test-abc" }
  );

  t.equal(result.retryable, false);
  t.end();
});

test("conflictErrorResponse - mark 422 as not retryable", (t) => {
  const result = conflictErrorResponse(422, "Idempotency key reused", {
    instance: "urn:uuid:test-def"
  });

  t.equal(result.retryable, false);
  t.equal(result.status, 422);
  t.end();
});

test("conflictErrorResponse - include idempotency_key when provided", (t) => {
  const result = conflictErrorResponse(409, "Fingerprint conflict", {
    instance: "urn:uuid:test-key",
    idempotencyKey: "my-key"
  });

  t.equal(result.idempotency_key, "my-key");
  t.end();
});

test("storeUnavailableResponse - use custom type URI and be retryable", (t) => {
  const result = storeUnavailableResponse({
    status: 503,
    instance: "urn:uuid:test-503"
  });

  t.equal(result.type, "https://js.idempot.dev/problems#store-unavailable");
  t.equal(result.retryable, true);
  t.end();
});
