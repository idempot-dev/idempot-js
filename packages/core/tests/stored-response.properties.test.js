import assert from "node:assert/strict";
import { test } from "tap";
import * as fc from "fast-check";
import { prepareCachedResponse, prepareStoredResponse } from "@idempot/core";

// Literal on purpose: a value from the source would hide a mistake there.
const COOKIE = "set-cookie";
const MARKER = "x-idempotent-body-encoding";
const REPLAYED = "x-idempotent-replayed";
const FRAMING = ["content-length", "transfer-encoding"];
const NULL_BODY_STATUSES = [204, 205, 304];

const status = fc.oneof(
  fc.integer({ min: 200, max: 599 }),
  fc.constantFrom(...NULL_BODY_STATUSES)
);

const text = fc.string({ unit: "binary" });
const bytes = fc.oneof(
  fc.uint8Array(),
  text.map((value) => new TextEncoder().encode(value))
);

const TOKEN_CHARACTERS = [..."abcxyz019!#$%&'*+-.^_`|~"];
const headerName = fc.oneof(
  fc.string({ unit: fc.constantFrom(...TOKEN_CHARACTERS), minLength: 1 }),
  fc.constantFrom(REPLAYED, ...FRAMING, "__proto__"),
  fc.mixedCase(fc.constantFrom(COOKIE, MARKER))
);
const headerText = fc.string();
const headerValue = fc.oneof(
  headerText,
  fc.nat(),
  fc.array(headerText, { minLength: 1, maxLength: 3 })
);

/**
 * Header entries as the adapters capture them: names in lower case, without
 * duplicates. Only the names that core removes in any letter case are mixed.
 * @param {fc.Arbitrary<any>} value
 */
const headerEntries = (value) =>
  fc.uniqueArray(fc.tuple(headerName, value), {
    selector: ([name]) => name.toLowerCase(),
    maxLength: 8
  });

/** The entries without the names, in any letter case */
const without = (entries, names) =>
  entries.filter(([name]) => !names.includes(name.toLowerCase()));

const check = (property) => fc.assert(property, { numRuns: 1000 });

test("property: a replay has the status, the headers and the bytes that were sent", async () =>
  check(
    fc.property(
      status,
      headerEntries(headerValue),
      bytes,
      fc.boolean(),
      (status, entries, sent, isArrayBuffer) => {
        const record = prepareStoredResponse({
          status,
          headers: Object.fromEntries(entries),
          body: isArrayBuffer ? new Uint8Array(sent).buffer : sent
        });
        // The stores save JSON or text columns.
        const replay = prepareCachedResponse(
          JSON.parse(JSON.stringify(record))
        );

        assert.equal(replay.status, status);
        assert.deepEqual(
          replay.headers,
          Object.fromEntries([
            ...without(entries, [COOKIE, MARKER, REPLAYED]).map(
              ([name, value]) => [name, [value].flat().join(", ")]
            ),
            [REPLAYED, "true"]
          ])
        );
        assert.deepEqual(
          replay.body,
          NULL_BODY_STATUSES.includes(status) ? null : Buffer.from(sent)
        );
        if (replay.text !== undefined) {
          assert.deepEqual(Buffer.from(replay.text), Buffer.from(sent));
        }
        assert.equal(replay.isSentBody, true);
      }
    )
  ));

test("property: each store can save the record", async () =>
  check(
    fc.property(headerEntries(headerValue), bytes, (entries, sent) => {
      const { headers, body } = prepareStoredResponse({
        status: 200,
        headers: Object.fromEntries(entries),
        body: sent
      });

      // PostgreSQL cannot save NUL, and UTF-8 cannot contain a lone surrogate.
      assert.ok(!body.includes("\0") && body.isWellFormed());
      assert.deepEqual(
        without(Object.entries(headers), [COOKIE]),
        Object.entries(headers)
      );
      for (const value of Object.values(headers)) {
        assert.equal(typeof value, "string");
      }
    })
  ));

test("property: a record from an earlier version replays without cookies and framing", async () =>
  check(
    fc.property(
      status,
      headerEntries(headerText),
      fc.option(text),
      (status, allEntries, body) => {
        const entries = without(allEntries, [MARKER]);
        const headers = Object.freeze(Object.fromEntries(entries));
        const replay = prepareCachedResponse(
          Object.freeze({ status, headers, body })
        );

        assert.equal(replay.status, status);
        assert.deepEqual(
          replay.headers,
          Object.fromEntries([
            ...without(entries, [COOKIE, REPLAYED, ...FRAMING]),
            [REPLAYED, "true"]
          ])
        );
        assert.equal(replay.text, body ?? "");
        assert.deepEqual(
          replay.body,
          NULL_BODY_STATUSES.includes(status) ? null : Buffer.from(body ?? "")
        );
        assert.equal(replay.isSentBody, false);
      }
    )
  ));
