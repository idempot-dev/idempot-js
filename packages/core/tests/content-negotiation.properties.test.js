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

const mediaType = fc.constantFrom(...FORMATS, "text/html");
const anyRange = fc.oneof(
  mediaType,
  fc.constantFrom("*/*", "application/*", "text/*", "image/*")
);
const weightAboveZero = fc.constantFrom(0.001, 0.1, 0.5, 0.9, 1);

test("property: without weights, the format follows the spec", async () =>
  fc.assert(
    fc.property(fc.array(anyRange, { maxLength: 6 }), (types) => {
      assert.equal(
        selectResponseFormat(types.join(", ")),
        expectedFormat(types.map((type) => [type, 1]))
      );
    }),
    { numRuns: 1000 }
  ));

test("property: without wildcards, the format follows the spec", async () =>
  fc.assert(
    fc.property(
      fc.array(fc.tuple(mediaType, weightAboveZero), { maxLength: 6 }),
      (ranges) => {
        assert.equal(
          selectResponseFormat(
            ranges.map(([type, q]) => `${type};q=${q}`).join(", ")
          ),
          expectedFormat(ranges)
        );
      }
    ),
    { numRuns: 1000 }
  ));
