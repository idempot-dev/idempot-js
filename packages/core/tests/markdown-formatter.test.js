import { test } from "tap";
import { formatAsMarkdown } from "../src/markdown-formatter.js";
import { missingKeyResponse } from "../src/problem-json.js";

test("markdown-formatter - format problem JSON as markdown with YAML frontmatter", (t) => {
  const problem = {
    type: "https://example.com/probs/out-of-credit",
    title: "You do not have enough credit",
    detail: "Your current balance is 30",
    status: 403,
    instance: "urn:uuid:test-123",
    retryable: false
  };

  const result = formatAsMarkdown(problem);

  t.ok(result.startsWith("---\n"));
  t.ok(result.includes('type: "https://example.com/probs/out-of-credit"'));
  t.ok(result.includes("status: 403"));
  t.ok(result.includes('instance: "urn:uuid:test-123"'));
  t.ok(result.includes("retryable: false"));
  t.ok(result.includes("# You do not have enough credit"));
  t.ok(result.includes("## What Happened"));
  t.ok(result.includes("Your current balance is 30"));
  t.end();
});

test("markdown-formatter - include retryable guidance", (t) => {
  const problem = {
    type: "https://example.com/probs/rate-limited",
    title: "Rate limited",
    detail: "Too many requests",
    status: 429,
    instance: "urn:uuid:test-456",
    retryable: true
  };

  const result = formatAsMarkdown(problem);

  t.ok(result.includes("retryable: true"));
  t.ok(result.includes("Wait and retry"));
  t.end();
});

test("markdown-formatter - include non-retryable guidance", (t) => {
  const problem = {
    type: "https://example.com/probs/invalid-key",
    title: "Invalid key",
    detail: "Key format is wrong",
    status: 400,
    instance: "urn:uuid:test-789",
    retryable: false
  };

  const result = formatAsMarkdown(problem);

  t.ok(result.includes("retryable: false"));
  t.ok(result.includes("Correct the issue"));
  t.end();
});

test("markdown-formatter - include idempotency_key when present", (t) => {
  const problem = {
    type: "https://example.com/probs/conflict",
    title: "Conflict",
    status: 409,
    instance: "urn:uuid:test-abc",
    retryable: false,
    idempotency_key: "my-key-123"
  };

  const result = formatAsMarkdown(problem);

  t.ok(result.includes('idempotency_key: "my-key-123"'));
  t.end();
});

test("markdown-formatter - has no idempotency_key without a key", (t) => {
  const result = formatAsMarkdown({
    type: "https://example.com/probs/missing-key",
    title: "Missing key",
    status: 400,
    instance: "urn:uuid:test-def",
    retryable: false
  });

  t.notMatch(result, "idempotency_key");
  t.end();
});

test("markdown-formatter - a key with quotes and a backslash", (t) => {
  const result = formatAsMarkdown({
    type: "https://example.com/probs/conflict",
    title: "Conflict",
    status: 409,
    instance: "urn:uuid:test-abc",
    retryable: false,
    idempotency_key: '"my-key\\123"'
  });

  t.match(result, 'idempotency_key: "\\"my-key\\\\123\\""\n');
  t.end();
});

test("markdown-formatter - a key with control characters that YAML does not permit", (t) => {
  const result = formatAsMarkdown({
    type: "https://example.com/probs/conflict",
    title: "Conflict",
    status: 409,
    instance: "urn:uuid:test-abc",
    retryable: false,
    idempotency_key: "my-key-\x7f\x80\x9f\xa1"
  });

  t.match(result, 'idempotency_key: "my-key-\\x7f\\x80\\x9f\xa1"\n');
  t.end();
});

test("markdown-formatter - a problem without a status and an instance", (t) => {
  const result = formatAsMarkdown(missingKeyResponse());

  t.match(result, "status: undefined\ninstance: undefined\n");
  t.end();
});
