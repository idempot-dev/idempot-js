import { test } from "tap";
import { generateFingerprint } from "@idempot/core";

const BYTE_ORDER_MARK = "\u{feff}";

test("generateFingerprint - handles empty body", async (t) => {
  const fp1 = await generateFingerprint("", []);
  const fp2 = await generateFingerprint("{}", []);

  t.ok(fp1, "should handle empty string");
  t.ok(fp2, "should handle empty JSON");
  t.not(fp1, fp2, "empty string and empty JSON should differ");
});

// Records from earlier versions have these values.
for (const [name, body, fingerprint] of [
  ["a JSON body", '{"b":1,"a":[true,null]}', "9a21b7707b0a4592"],
  ["a text body", "plain text", "72897690574bebc8"],
  ["a binary body", Buffer.from("08c801", "hex"), "e88eafd469e7499a"],
  [
    "a binary body with a hash that starts with zero",
    Buffer.from("800000", "hex"),
    "0a4337a68085dd94"
  ],
  ["an empty body", "", "ef46db3751d8e999"]
]) {
  test(`generateFingerprint - gives the stored value for ${name}`, async (t) => {
    t.equal(await generateFingerprint(body), fingerprint);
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

for (const [name, body1, body2, excludeFields] of [
  [
    "integers above the safe limit",
    '{"id":9007199254740992}',
    '{"id":9007199254740993}'
  ],
  ["a number that is too large, and null", '{"n":1e999}', '{"n":null}'],
  [
    "bytes with and without a byte order mark",
    Buffer.from(`${BYTE_ORDER_MARK}{"a":1}`),
    Buffer.from('{"a":1}')
  ],
  [
    "different values of an excluded field length",
    '{"length":1}',
    '{"length":2}',
    ["length"]
  ],
  [
    "different fields of the items",
    '{"items":[{"traceId":1},{"traceId":2}]}',
    '{"items":[{"traceId":3},{"traceId":4}]}',
    ["$.items[*].traceId"]
  ]
]) {
  test(`generateFingerprint - the same for ${name}`, async (t) => {
    t.equal(
      await generateFingerprint(body1, excludeFields),
      await generateFingerprint(body2, excludeFields)
    );
  });
}

for (const [name, body1, body2, excludeFields] of [
  ["whitespace in a body that is not JSON", "a b", "a  b"],
  [
    "another number of excluded items",
    '{"items":[1,2]}',
    '{"items":[1,2,3]}',
    ["$.items[*]"]
  ],
  ["an empty entry", '{"":1}', '{"":2}', [""]],
  ["a field that has a JSONPath as its name", '{"$.a":1}', '{"$.a":2}', ["$.a"]]
]) {
  test(`generateFingerprint - different for ${name}`, async (t) => {
    t.not(
      await generateFingerprint(body1, excludeFields),
      await generateFingerprint(body2, excludeFields)
    );
  });
}

for (const [name, body1, body2, excludeFields] of [
  [
    "a wildcard and the first item",
    '{"items":[1,2]}',
    '{"items":[8,2]}',
    ["$.items[*]"]
  ],
  [
    "a slice and the first item",
    '{"items":[1,2]}',
    '{"items":[8,2]}',
    ["$.items[0:1]"]
  ],
  [
    "a filter and the first item",
    '{"items":[{"k":1,"v":1}]}',
    '{"items":[{"k":1,"v":2}]}',
    ["$.items[?(@.k==1)]"]
  ],
  [
    "two filters that match different items",
    '{"items":[{"k":1},{"k":2}]}',
    '{"items":[{"k":1,"v":1},{"k":2,"v":2}]}',
    ["$.items[?(@.k==1)]", "$.items[?(@.k==2)]"]
  ],
  [
    "a slice after an entry for the same item",
    '{"items":[1]}',
    '{"items":[2]}',
    ["$.items[0]", "$.items[0:1]"]
  ],
  [
    "a filter and an item that is null",
    '{"items":[null,{"k":1}]}',
    '{"items":[null,{"k":1,"v":2}]}',
    ["$.items[?(@.k==1)]"]
  ]
]) {
  test(`generateFingerprint - excludes with ${name}`, async (t) => {
    t.equal(
      await generateFingerprint(body1, excludeFields),
      await generateFingerprint(body2, excludeFields)
    );
  });
}

test("generateFingerprint - rejects invalid excludeFields", async (t) => {
  await t.rejects(generateFingerprint("{}", "timestamp"), {
    message: "excludeFields must be an array"
  });
});

test("generateFingerprint - the order of the entries", async (t) => {
  const body = '{"items":[{"k":0},{"k":1,"v":2}]}';
  const entries = ["$.items[*].k", "$.items[?(@.k==1)]"];

  t.equal(
    await generateFingerprint(body, entries),
    await generateFingerprint(body, entries.toReversed())
  );
});

for (const [name, body, excludeFields] of [
  ["the length of an array at the root", "[1,2]", ["length"]],
  ["the length of a nested array", '{"items":[1,2]}', ["$.items.length"]],
  ["the length of a string", '{"items":"abc"}', ["$.items.length"]],
  ["a character of a string", '{"items":"abc"}', ["$.items[0]"]],
  ["the root, as the parent of a match", '{"a":1}', ["$.a^"]],
  ["a filter on null", '{"items":[null]}', ["$.items[?(@.k==1)]"]]
]) {
  test(`generateFingerprint - no effect of ${name}`, async (t) => {
    t.equal(
      await generateFingerprint(body, excludeFields),
      await generateFingerprint(body)
    );
  });
}
