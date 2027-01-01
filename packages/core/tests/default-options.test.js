import { test } from "tap";
import { defaultOptions } from "@idempot/core";

test("defaultOptions - has the default key length limits", (t) => {
  t.equal(defaultOptions.minKeyLength, 21);
  t.equal(defaultOptions.maxKeyLength, 255);
  t.end();
});

test("defaultOptions - excludes no field from the fingerprint", (t) => {
  t.strictSame(defaultOptions.excludeFields, []);
  t.end();
});

test("defaultOptions - has the default of each resilience option", (t) => {
  t.strictSame(defaultOptions.resilience, {
    timeoutMs: 500,
    maxRetries: 3,
    retryDelayMs: 100,
    errorThresholdPercentage: 50,
    resetTimeoutMs: 30000,
    volumeThreshold: 10
  });
  t.end();
});
