import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { test } from "tap";
import * as fc from "fast-check";
import { generateFingerprint } from "@idempot/core";

/**
 * A JSON value. A `Map` is an object: it keeps the order of the keys, and
 * `__proto__` is a key as all others.
 * @typedef {null | boolean | number | string | JsonNode[] | Map<string, JsonNode>} JsonNode
 */

// These names have a special meaning in JavaScript, or look like an index.
const specialName = fc.constantFrom("length", "__proto__", "0", "1");
// A JSONPath can contain these names without quotes.
const pathName = fc.oneof(specialName, fc.constantFrom("a", "b", "c"));
const anyName = fc.oneof(pathName, fc.string());

const { node, objectNode } = fc.letrec((tie) => ({
  node: fc.oneof(
    { maxDepth: 4 },
    fc.constant(null),
    fc.boolean(),
    fc.integer({ min: -3, max: 3 }),
    fc.double({ noNaN: true, noDefaultInfinity: true }),
    fc.string(),
    fc.array(tie("node"), { maxLength: 4 }),
    tie("objectNode")
  ),
  objectNode: fc
    .uniqueArray(fc.tuple(anyName, tie("node")), {
      maxLength: 4,
      selector: ([name]) => name
    })
    .map((entries) => new Map(entries))
}));

/**
 * @param {JsonNode} value
 * @param {{space?: string, isReversed?: boolean}} [format]
 * @returns {string}
 */
function toText(value, format = {}) {
  const { space = "", isReversed = false } = format;
  if (Array.isArray(value)) {
    const items = value.map((item) => space + toText(item, format) + space);
    return `[${items.join(",")}]`;
  }
  if (value instanceof Map) {
    const fields = Array.from(
      value,
      ([name, field]) =>
        `${space}${JSON.stringify(name)}${space}:${space}${toText(field, format)}${space}`
    );
    return `{${(isReversed ? fields.reverse() : fields).join(",")}}`;
  }
  return JSON.stringify(value);
}

const withField = (object, name, value) => new Map(object).set(name, value);
const withoutField = (object, name) =>
  new Map([...object].filter(([key]) => key !== name));

/** Functions that put a value in an object or in an array, among other values */
const container = fc.oneof(
  fc.tuple(objectNode, anyName).map(
    ([object, name]) =>
      (value) =>
        withField(object, name, value)
  ),
  fc
    .tuple(fc.array(node, { maxLength: 2 }), fc.array(node, { maxLength: 2 }))
    .map(([before, after]) => (value) => [...before, value, ...after])
);

/** Two values that are different in one place at most */
const similarPair = fc
  .tuple(fc.array(container, { maxLength: 3 }), node, node)
  .map(([containers, ...values]) =>
    values.map((value) =>
      containers.reduce((content, wrap) => wrap(content), value)
    )
  );

const check = (property) => fc.assert(property, { numRuns: 1000 });

test("property: key order and whitespace do not change the fingerprint", () =>
  check(
    fc.asyncProperty(node, async (value) => {
      assert.equal(
        await generateFingerprint(
          toText(value, { space: " \n\t", isReversed: true })
        ),
        await generateFingerprint(toText(value))
      );
    })
  ));

test("property: text and its UTF-8 bytes give the same fingerprint", () =>
  check(
    fc.asyncProperty(
      fc.oneof(node.map(toText), fc.string({ unit: "binary" })),
      async (text) => {
        fc.pre(!text.startsWith("\u{feff}"));
        const bytes = new TextEncoder().encode(text);
        const fingerprint = await generateFingerprint(text);

        assert.equal(await generateFingerprint(bytes), fingerprint);
        assert.equal(await generateFingerprint(bytes.buffer), fingerprint);
      }
    )
  ));

test("property: only equal values give the same fingerprint", () =>
  check(
    fc.asyncProperty(
      fc.oneof(similarPair, fc.tuple(node, node)),
      async (values) => {
        const [text1, text2] = values.map((value) => toText(value));

        assert.equal(
          (await generateFingerprint(text1)) ===
            (await generateFingerprint(text2)),
          isDeepStrictEqual(JSON.parse(text1), JSON.parse(text2))
        );
      }
    )
  ));

test("property: an excluded field at the root is the same as no field", () =>
  check(
    fc.asyncProperty(objectNode, anyName, node, async (object, name, value) => {
      // An empty entry has no effect.
      fc.pre(name !== "" && !name.startsWith("$."));

      assert.equal(
        await generateFingerprint(toText(withField(object, name, value)), [
          name
        ]),
        await generateFingerprint(toText(withoutField(object, name)))
      );
    })
  ));

test("property: an excluded nested field is the same as no field", () =>
  check(
    fc.asyncProperty(
      fc.array(fc.tuple(objectNode, pathName), { minLength: 1, maxLength: 3 }),
      objectNode,
      pathName,
      node,
      async (parents, object, name, value) => {
        const nest = (content) =>
          parents.reduceRight(
            (inner, [parent, key]) => withField(parent, key, inner),
            content
          );
        const path = ["$", ...parents.map(([, key]) => key), name].join(".");

        assert.equal(
          await generateFingerprint(
            toText(nest(withField(object, name, value))),
            [path]
          ),
          await generateFingerprint(toText(nest(withoutField(object, name))))
        );
      }
    )
  ));

/** Entries that match fields, items, parts of a string, names, or nothing */
const entry = fc.oneof(
  anyName.filter((name) => !name.startsWith("$.")),
  fc.constantFrom(
    "$..length",
    "$.*",
    "$.*~",
    "$.*[0]",
    "$.a",
    "$.a^",
    "$.a.b",
    "$.a[*]",
    "$.a[*].b",
    "$.a[*].length",
    "$.a[*][0]",
    "$.a[0]",
    "$.a[0:1]",
    "$.a[?(@.b)]",
    "$.a[?(@.b==1)]"
  )
);

// The names in `entry` match often in this body.
const matchingBody = fc
  .array(
    fc.oneof(
      node,
      fc.string({ minLength: 1 }),
      fc
        .tuple(fc.integer({ min: 0, max: 2 }), node)
        .map(([b, c]) => new Map(Object.entries({ b, c })))
    ),
    { maxLength: 3 }
  )
  .map((items) => new Map([["a", items]]));
const anyBody = fc.oneof(node, matchingBody);

test("property: excluded items change the fingerprint only by their number", () =>
  check(
    fc.asyncProperty(
      fc.array(node, { maxLength: 4 }),
      fc.array(node, { maxLength: 4 }),
      fc.array(fc.constantFrom("$.a[0]", "$.a[0:1]", "$.a[?(@.b)]")),
      async (items1, items2, otherEntries) => {
        const fingerprint = (items) =>
          generateFingerprint(toText(new Map([["a", items]])), [
            "$.a[*]",
            ...otherEntries
          ]);
        const sameNumber = items1.map((_, i) => items2[i] ?? null);

        assert.equal(await fingerprint(sameNumber), await fingerprint(items1));
        assert.equal(
          (await fingerprint(items1)) === (await fingerprint(items2)),
          items1.length === items2.length
        );
      }
    )
  ));

test("property: the order of the entries does not change the fingerprint", () =>
  check(
    fc.asyncProperty(
      anyBody,
      fc.array(entry, { maxLength: 4 }),
      async (body, entries) => {
        // This also shows that no entry causes an error.
        assert.equal(
          await generateFingerprint(toText(body), entries),
          await generateFingerprint(toText(body), entries.toReversed())
        );
      }
    )
  ));
