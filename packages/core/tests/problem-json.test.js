import { test } from "tap";
import {
  conflictErrorResponse,
  keyValidationErrorResponse,
  missingKeyResponse,
  scopeUnavailableResponse,
  storeUnavailableResponse
} from "../src/problem-json.js";
import { IDEMPOTENCY_KEY_PROCESSING_MESSAGE } from "../src/validation.js";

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

for (const [name, result] of [
  [
    "keyValidationErrorResponse",
    keyValidationErrorResponse("Key too short", { status: 400 })
  ],
  ["conflictErrorResponse", conflictErrorResponse(409, "Fingerprint conflict")]
]) {
  test(`${name} - has no idempotency_key without a key`, (t) => {
    t.notOk("idempotency_key" in result);
    t.end();
  });
}

test("conflictErrorResponse - mark concurrent requests as retryable", (t) => {
  const result = conflictErrorResponse(
    409,
    IDEMPOTENCY_KEY_PROCESSING_MESSAGE,
    { instance: "urn:uuid:test-789" }
  );

  t.equal(result.retryable, true);
  t.equal(result.status, 409);
  t.match(result.type, /#section-2\.6$/);
  t.equal(result.title, "A request is outstanding for this Idempotency-Key");
  t.equal(result.detail, IDEMPOTENCY_KEY_PROCESSING_MESSAGE);
  t.end();
});

test("conflictErrorResponse - mark fingerprint conflict as not retryable", (t) => {
  const result = conflictErrorResponse(
    409,
    "This request was already processed with a different idempotency key",
    { instance: "urn:uuid:test-abc" }
  );

  t.equal(result.retryable, false);
  t.match(result.type, /#section-2\.2$/);
  t.equal(result.title, "Fingerprint conflict");
  t.end();
});

test("conflictErrorResponse - do not infer a concurrent request from similar text", (t) => {
  const result = conflictErrorResponse(
    409,
    "The payload is already being processed with a different key",
    { instance: "urn:uuid:test-similar" }
  );

  t.equal(result.retryable, false);
  t.match(result.type, /#section-2\.2$/);
  t.end();
});

test("conflictErrorResponse - mark 422 as not retryable", (t) => {
  const result = conflictErrorResponse(422, "Idempotency key reused", {
    instance: "urn:uuid:test-def"
  });

  t.equal(result.retryable, false);
  t.equal(result.status, 422);
  t.match(result.type, /#section-2\.2$/);
  t.equal(result.title, "Idempotency-Key is already used");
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

test("scopeUnavailableResponse - is retryable and has no key", (t) => {
  t.strictSame(
    scopeUnavailableResponse({ status: 503, instance: "urn:uuid:test-scope" }),
    {
      type: "https://js.idempot.dev/problems#scope-unavailable",
      title: "Request scope is unavailable",
      detail:
        "The server cannot find the scope of the idempotency key. Please retry.",
      status: 503,
      instance: "urn:uuid:test-scope",
      retryable: true
    }
  );
  t.end();
});
