import { test } from "tap";
import {
  parseAcceptHeader,
  selectResponseFormat
} from "../src/content-negotiation.js";

const PROBLEM = "application/problem+json";
const JSON_FORMAT = "application/json";
const MARKDOWN = "text/markdown";

for (const [name, header, expected] of [
  ["no header", undefined, []],
  ["an empty header", "", []],
  ["a header with only whitespace", " ", []],
  ["no weight", "application/json", [{ type: "application/json", q: 1 }]],
  ["a wildcard", "*/*", [{ type: "*/*", q: 1 }]],
  [
    "different weights, highest first",
    "application/json;q=0.5, text/markdown;q=0.9",
    [
      { type: "text/markdown", q: 0.9 },
      { type: "application/json", q: 0.5 }
    ]
  ],
  [
    "the same weight, in the order of the header",
    "text/markdown, application/json",
    [
      { type: "text/markdown", q: 1 },
      { type: "application/json", q: 1 }
    ]
  ],
  ["a weight of 0", "text/markdown;q=0", [{ type: "text/markdown", q: 0 }]],
  [
    "an uppercase media type",
    "TEXT/Markdown",
    [{ type: "text/markdown", q: 1 }]
  ],
  [
    "an uppercase q",
    "text/markdown;Q=0.5",
    [{ type: "text/markdown", q: 0.5 }]
  ],
  [
    "whitespace",
    " text/markdown\t; q = 0.5 ",
    [{ type: "text/markdown", q: 0.5 }]
  ],
  [
    "an unknown parameter that has a number",
    "text/markdown;level=0.5",
    [{ type: "text/markdown", q: 1 }]
  ],
  [
    "an unknown parameter",
    "text/markdown;charset=utf-8;q=0.5",
    [{ type: "text/markdown", q: 0.5 }]
  ]
]) {
  test(`parseAcceptHeader - ${name}`, (t) => {
    t.strictSame(parseAcceptHeader(header), expected);
    t.end();
  });
}

for (const [parameters, q] of [
  ["q=0.5abc", 0.5],
  ["q=0abc", 0],
  ["q=0x1", 0],
  ["q=0.", 0],
  ["q=1e-1", 0.1],
  ["q=abc", 1],
  ["q=2", 1],
  ["q=-1", 1],
  ["q=", 1],
  ["q", 1],
  ["q=0.5;q=0.1", 0.1],
  ["q=0.5;q=1", 1],
  ["q=0.5;q=abc", 0.5]
]) {
  test(`parseAcceptHeader - the weight of ${parameters}`, (t) => {
    t.strictSame(parseAcceptHeader(`text/markdown;${parameters}`), [
      { type: "text/markdown", q }
    ]);
    t.end();
  });
}

for (const [header, expected] of [
  [undefined, PROBLEM],
  ["", PROBLEM],
  ["*/*", PROBLEM],
  ["application/problem+json", PROBLEM],
  ["application/json", JSON_FORMAT],
  ["text/markdown", MARKDOWN],
  ["text/*", MARKDOWN],
  ["application/*", PROBLEM],
  ["text/html", PROBLEM],
  [", text/markdown,", MARKDOWN],
  ["image/*", PROBLEM],
  // Different weights
  ["application/json;q=0.8, text/markdown;q=0.9", MARKDOWN],
  [
    "text/markdown;q=0.1, application/json;q=0.5, text/markdown;q=0.9",
    MARKDOWN
  ],
  // The most specific media range
  ["text/*;q=0.9, text/markdown;q=0.1, application/json;q=0.5", JSON_FORMAT],
  // The same weight
  ["text/markdown, application/json", MARKDOWN],
  ["application/json, text/plain, */*", JSON_FORMAT],
  ["*/*, application/json", PROBLEM],
  ["*/*, application/problem+json", PROBLEM],
  ["*/*, application/*", PROBLEM],
  ["*/*;q=0.1, text/markdown, application/json", MARKDOWN],
  [
    "*/*;q=0.9, text/markdown;q=0.5, application/json;q=0.5, application/problem+json;q=0.5",
    MARKDOWN
  ],
  [
    "text/markdown;q=0.1, application/json;q=0.9, text/markdown;q=0.9",
    JSON_FORMAT
  ],
  // A weight of 0
  ["application/problem+json;q=0, */*", JSON_FORMAT],
  ["text/markdown;q=0", PROBLEM],
  ["*/*;q=0", PROBLEM],
  // Letter case
  ["TEXT/Markdown", MARKDOWN],
  ["text/markdown;Q=0.1, application/json;q=0.5", JSON_FORMAT],
  // Other parameters and invalid weights
  [
    "text/*;q=0.9, text/markdown;charset=iso-8859-1;q=0, application/json;q=0.5",
    JSON_FORMAT
  ],
  ["application/json;version=1", JSON_FORMAT],
  ["application/json;q=0.5, text/markdown;q=abc", MARKDOWN],
  ["application/json;q=0.5abc, text/markdown;q=0.6", MARKDOWN],
  ["application/json;q=0.5;q=abc, text/markdown;q=0.6", MARKDOWN]
]) {
  test(`selectResponseFormat - ${header}`, (t) => {
    t.equal(selectResponseFormat(header), expected);
    t.end();
  });
}
