import { test } from "tap";
import {
  parseAcceptHeader,
  selectResponseFormat
} from "../src/content-negotiation.js";

test("parseAcceptHeader - parse single type without q-value", (t) => {
  const result = parseAcceptHeader("application/json");
  t.strictSame(result, [{ type: "application/json", q: 1 }]);
  t.end();
});

test("parseAcceptHeader - parse multiple types with q-values", (t) => {
  const result = parseAcceptHeader(
    "text/markdown;q=0.9, application/json;q=0.8"
  );
  t.equal(result.length, 2);
  t.equal(result[0].type, "text/markdown");
  t.equal(result[0].q, 0.9);
  t.equal(result[1].type, "application/json");
  t.equal(result[1].q, 0.8);
  t.end();
});

test("parseAcceptHeader - sort by q-value descending", (t) => {
  const result = parseAcceptHeader(
    "application/json;q=0.5, text/markdown;q=0.9"
  );
  t.equal(result[0].type, "text/markdown");
  t.equal(result[1].type, "application/json");
  t.end();
});

test("parseAcceptHeader - handle wildcard */*", (t) => {
  const result = parseAcceptHeader("*/*");
  t.strictSame(result, [{ type: "*/*", q: 1 }]);
  t.end();
});

test("parseAcceptHeader - return empty array for empty header", (t) => {
  const result = parseAcceptHeader("");
  t.strictSame(result, []);
  t.end();
});

test("selectResponseFormat - default to problem+json for empty header", (t) => {
  const result = selectResponseFormat("");
  t.equal(result, "application/problem+json");
  t.end();
});

test("selectResponseFormat - select problem+json when specified", (t) => {
  const result = selectResponseFormat("application/problem+json");
  t.equal(result, "application/problem+json");
  t.end();
});

test("selectResponseFormat - select markdown when specified", (t) => {
  const result = selectResponseFormat("text/markdown");
  t.equal(result, "text/markdown");
  t.end();
});

test("selectResponseFormat - select based on highest q-value", (t) => {
  const result = selectResponseFormat(
    "application/json;q=0.8, text/markdown;q=0.9"
  );
  t.equal(result, "text/markdown");
  t.end();
});

test("selectResponseFormat - fallback to problem+json for unsupported types", (t) => {
  const result = selectResponseFormat("text/html");
  t.equal(result, "application/problem+json");
  t.end();
});

test("selectResponseFormat - handle */* wildcard", (t) => {
  const result = selectResponseFormat("*/*");
  t.equal(result, "application/problem+json");
  t.end();
});

test("selectResponseFormat - handle application/* wildcard", (t) => {
  const result = selectResponseFormat("application/*");
  t.ok(result.startsWith("application/"));
  t.end();
});

test("selectResponseFormat - select json when explicitly requested", (t) => {
  const result = selectResponseFormat("application/json");
  t.equal(result, "application/json");
  t.end();
});
