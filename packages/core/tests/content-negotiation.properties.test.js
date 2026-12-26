import assert from "node:assert/strict";
import { test } from "tap";
import * as fc from "fast-check";
import { selectResponseFormat } from "@idempot/core";

/** @typedef {[type: string, q: number]} MediaRange */

// Literal on purpose: a value from the source would hide a mistake there.
const FORMATS = [
  "application/problem+json",
  "application/json",
  "text/markdown"
];

/** How specific the media range is for the format, or -1 if it does not match */
const specificity = (type, format) => {
  if (type === format) {
    return 2;
  }
  if (type === `${format.split("/")[0]}/*`) {
    return 1;
  }
  return type === "*/*" ? 0 : -1;
};

/**
 * The format that the spec `error-response-format` requires
 * @param {MediaRange[]} ranges
 */
const expectedFormat = (ranges) => {
  const weight = (format) => {
    const levels = ranges.map(([type]) => specificity(type, format));
    const level = Math.max(-1, ...levels);
    return level === -1
      ? 0
      : Math.max(
          ...ranges.filter((_, i) => levels[i] === level).map(([, q]) => q)
        );
  };
  const highest = Math.max(...FORMATS.map(weight));
  if (highest === 0) {
    return "application/problem+json";
  }
  const best = FORMATS.filter((format) => weight(format) === highest);
  const matches = (type) =>
    best.filter((format) => specificity(type, format) >= 0);
  const [type] = ranges.find(
    ([type, q]) => q === highest && matches(type).length > 0
  );
  return matches(type)[0];
};

const mediaRange = fc.tuple(
  fc.constantFrom(
    ...FORMATS,
    "text/html",
    "*/*",
    "application/*",
    "text/*",
    "image/*"
  ),
  fc.constantFrom(0, 0.001, 0.1, 0.5, 0.9, 1)
);

const space = fc.constantFrom("", " ", "\t");
/** Writes a media range with random letter case and optional whitespace */
const written = mediaRange.chain(([type, q]) =>
  fc
    .record({
      type: fc.mixedCase(fc.constant(type)),
      name: fc.constantFrom("q", "Q"),
      omitWeight: fc.boolean(),
      spaces: fc.array(space, { minLength: 6, maxLength: 6 })
    })
    .map(({ type: text, name, omitWeight, spaces: s }) => ({
      range: [type, q],
      text:
        omitWeight && q === 1
          ? `${s[0]}${text}${s[1]}`
          : `${s[0]}${text}${s[1]};${s[2]}${name}${s[3]}=${s[4]}${q}${s[5]}`
    }))
);

test("property: the format follows the spec", async () =>
  fc.assert(
    fc.property(fc.array(written, { maxLength: 6 }), (items) => {
      assert.equal(
        selectResponseFormat(items.map(({ text }) => text).join(",")),
        expectedFormat(items.map(({ range }) => range))
      );
    }),
    { numRuns: 1000 }
  ));
