import { test } from "tap";
import { applyDefaults } from "@idempot/core";

const defaults = { required: true, retries: 3, fields: [] };

test("applyDefaults - fills in missing and undefined options", (t) => {
  t.strictSame(applyDefaults(defaults), defaults);
  t.strictSame(applyDefaults(defaults, {}), defaults);
  t.strictSame(
    applyDefaults(defaults, {
      required: undefined,
      retries: undefined,
      fields: undefined
    }),
    defaults
  );
  t.end();
});

test("applyDefaults - keeps all other values", (t) => {
  const options = { required: false, retries: 0, fields: null };

  t.strictSame(applyDefaults(defaults, options), options);
  t.end();
});

test("applyDefaults - keeps unknown options", (t) => {
  t.ok("unknown" in applyDefaults(defaults, { unknown: undefined }));
  t.end();
});

test("applyDefaults - does not change its arguments", (t) => {
  const options = { required: undefined };

  applyDefaults(defaults, options);

  t.strictSame(options, { required: undefined });
  t.strictSame(defaults, { required: true, retries: 3, fields: [] });
  t.end();
});
