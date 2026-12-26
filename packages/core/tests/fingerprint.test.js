import { test } from "tap";
import { generateFingerprint } from "@idempot/core";

test("generateFingerprint - identical JSON produces identical hash", async (t) => {
  const body1 = JSON.stringify({ foo: "bar", baz: 123 });
  const body2 = JSON.stringify({ baz: 123, foo: "bar" });

  const fp1 = await generateFingerprint(body1, []);
  const fp2 = await generateFingerprint(body2, []);

  t.equal(fp1, fp2, "fingerprints should match for equivalent JSON");
  t.ok(fp1.length > 0, "fingerprint should be non-empty");
});

test("generateFingerprint - excludes root-level fields", async (t) => {
  const body1 = JSON.stringify({
    foo: "bar",
    timestamp: "2024-01-01",
    baz: 123
  });
  const body2 = JSON.stringify({
    foo: "bar",
    timestamp: "2024-01-02",
    baz: 123
  });

  const fp1 = await generateFingerprint(body1, ["timestamp"]);
  const fp2 = await generateFingerprint(body2, ["timestamp"]);

  t.equal(fp1, fp2, "fingerprints should match when excluded field differs");
});

test("generateFingerprint - excludes nested fields via JSONPath", async (t) => {
  const body1 = JSON.stringify({
    foo: "bar",
    metadata: { requestId: "req-1", clientId: "client-a" }
  });
  const body2 = JSON.stringify({
    foo: "bar",
    metadata: { requestId: "req-2", clientId: "client-a" }
  });

  const fp1 = await generateFingerprint(body1, ["$.metadata.requestId"]);
  const fp2 = await generateFingerprint(body2, ["$.metadata.requestId"]);

  t.equal(fp1, fp2, "fingerprints should match when nested field excluded");
});

test("generateFingerprint - handles non-JSON bodies", async (t) => {
  const body1 = "plain text body";
  const body2 = "plain text body";
  const body3 = "different text";

  const fp1 = await generateFingerprint(body1, []);
  const fp2 = await generateFingerprint(body2, []);
  const fp3 = await generateFingerprint(body3, []);

  t.equal(fp1, fp2, "identical plain text should have same fingerprint");
  t.not(fp1, fp3, "different plain text should have different fingerprint");
});

test("generateFingerprint - handles empty body", async (t) => {
  const fp1 = await generateFingerprint("", []);
  const fp2 = await generateFingerprint("{}", []);

  t.ok(fp1, "should handle empty string");
  t.ok(fp2, "should handle empty JSON");
  t.not(fp1, fp2, "empty string and empty JSON should differ");
});

test("generateFingerprint - handles arrays", async (t) => {
  const body1 = JSON.stringify({ items: [1, 2, 3] });
  const body2 = JSON.stringify({ items: [1, 2, 3] });

  const fp1 = await generateFingerprint(body1, []);
  const fp2 = await generateFingerprint(body2, []);

  t.equal(fp1, fp2, "arrays should be handled correctly");
});

test("generateFingerprint - handles JSONPath errors in callback", async (t) => {
  const body = JSON.stringify({ foo: "bar" });

  const fp = await generateFingerprint(body, ["$.foo"]);

  t.ok(fp, "should still produce fingerprint");
});

test("generateFingerprint - a __proto__ key at the root", async (t) => {
  const body1 = '{"amount":1,"__proto__":{"x":1}}';
  const body2 = '{"amount":1,"__proto__":{"x":2}}';
  const body3 = '{"amount":1}';

  const fp1 = await generateFingerprint(body1, []);
  const fp2 = await generateFingerprint(body2, []);
  const fp3 = await generateFingerprint(body3, []);

  t.not(fp1, fp2, "the value of the key changes the fingerprint");
  t.not(fp1, fp3, "the presence of the key changes the fingerprint");
});

test("generateFingerprint - a nested __proto__ key", async (t) => {
  const body1 = '{"items":[{"__proto__":1}]}';
  const body2 = '{"items":[{"__proto__":2}]}';

  const fp1 = await generateFingerprint(body1, []);
  const fp2 = await generateFingerprint(body2, []);

  t.not(fp1, fp2, "the value of the key changes the fingerprint");
});

for (const [name, text] of [
  ["JSON", '{"b":"é","a":1}'],
  ["text that is not JSON", "café"],
  ["an empty body", ""]
]) {
  test(`generateFingerprint - the bytes of ${name} give the fingerprint of the text`, async (t) => {
    const bytes = new TextEncoder().encode(text);
    const fingerprint = await generateFingerprint(text);

    t.equal(await generateFingerprint(bytes), fingerprint);
    t.equal(await generateFingerprint(bytes.buffer), fingerprint);
  });
}

test("generateFingerprint - bytes that are not UTF-8", async (t) => {
  const bytes = Buffer.from("08c801", "hex");
  const fingerprint = await generateFingerprint(bytes);

  t.match(fingerprint, /^[0-9a-f]{16}$/);
  t.equal(await generateFingerprint(Buffer.from(bytes)), fingerprint);
  t.not(
    await generateFingerprint(Buffer.from("08c901", "hex")),
    fingerprint,
    "different bytes change the fingerprint"
  );
  t.not(
    await generateFingerprint(bytes.toString()),
    fingerprint,
    "the text with replacement characters has another fingerprint"
  );
});
