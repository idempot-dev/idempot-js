# Design

## Context

See `proposal.md` for the motivation. These facts come from probes on Node 24.20.0 and Bun 1.5.0:

- The callback for a JSONPath match skips the match if `payload.parentProperty` is falsy. For a wildcard, a slice and a filter, the index of the first item is the number `0`. For `$.items[0]` it is the string `"0"`, so that form works today.
- `delete` throws a `TypeError` for the `length` of an array, because modules use strict mode. `Reflect.deleteProperty` returns `false` instead, but throws if the target is not an object. `jsonpath-plus` also matches the `length` and the characters of a string.
- `delete` on an array item leaves a hole, and `JSON.stringify` writes a hole as `null`. The other items keep their index.
- The current code deletes while `jsonpath-plus` searches, one entry at a time. A later filter then fails on the hole, and a later slice fails with `loc.indexOf is not a function`.
- A filter throws if it reads a field of `null`. With `ignoreEvalErrors`, `jsonpath-plus` skips that item. It still throws for a syntax error in the filter.
- `JSON.parse` accepted 200,000 nested levels on both runtimes. On Node, `sortKeys` overflows the stack at approximately 2,300 to 2,700 levels, and `JSON.stringify` at approximately 4,500. On Bun, both accepted 20,000 levels and failed at 50,000.
- Both runtimes throw a `RangeError` with a message that starts with `Maximum call stack size exceeded`.
- Express and Fastify give a parsed body. `parsed-body.js` calls `JSON.stringify` on it, in `readBody`. Hono and Bun give the bytes. In all adapters, the error occurs in `claimKey`, before the first call to the store.

## Goals / Non-Goals

**Goals:**

- Each fix is in `packages/core/src`, so that all adapters get it.
- For an entry that works today without a wildcard, a slice or a filter, the fingerprint stays the same.

**Non-Goals:**

- A fixed or configurable limit for nested levels.
- Precision for numbers above the safe limit. Body parsers such as `express.json()` lose it before the middleware runs.
- A different hash or a version number in the fingerprint.
- The parsed values that Express and Fastify cannot tell apart, for example `null` and `0`, or `"1"` and `1`. `parsed-body.js` gives the same text for them. The spec records this.
- A check of the JSONPath syntax at startup. A filter with a syntax error continues to cause an error for each body that it applies to.

## Decisions

### 1. Find all matches first, then delete

For a body that is an object or an array, the code first finds the matches of all JSONPaths in the unmodified body, with `ignoreEvalErrors: true`. It searches two times, with `resultType: "parent"` and with `resultType: "parentProperty"`, and the two results have the same order. It then deletes the fields at the root and the matches with `Reflect.deleteProperty`. It skips a match if its parent is not an object, or if it has no `parentProperty`, as for `$.items~`.

No search sees a hole, so the order of the entries has no effect. The first item and the `length` of an array need no special case. All other bodies have no fields, so `excludeFields` has no effect on them.

In a prototype, 5,000 random combinations of bodies and entries caused no error. With four entries and a small body, a fingerprint took 18 µs, and 15 µs before the change.

Alternatives:

- One search with `resultType: "all"`. It also makes the path of each match, which takes quadratic time for nested matches. With `$..a` and a body of 96 kB, it took 3.7 seconds, and the two searches took 0.3 seconds.
- Delete in the callback with `Reflect.deleteProperty`. A later filter or slice then fails on the hole, also for configurations that work today.
- Write `null` in place of an excluded item. The order of the entries then still has an effect.

### 2. An excluded array item stays as `null`

An excluded item continues to count. The fingerprints of bodies with other excluded items thus stay the same.

Alternative: remove the item from the array. This changes more fingerprints at the upgrade, and an index in a later entry then points to a different item.

### 3. The request flow catches the stack overflow

`claimKey` catches an error from `readBody` or `generateFingerprint`. If it is a stack overflow, the flow refuses the request with a new problem response. It throws all other errors again.

A stack overflow is a `RangeError` with a message that starts with `Maximum call stack size exceeded`. The type alone is not sufficient: `toISOString` of an invalid date also throws a `RangeError`, and that is a fault of the application.

Alternatives:

- A fixed limit. Each request then pays for a check of its nested levels, and the project must select and document a number.
- Code without recursion in place of `JSON.stringify` and `sortKeys`. It must also do what `JSON.stringify` does for `toJSON`.

### 4. The problem response

| Field       | Value                                                                         |
| ----------- | ----------------------------------------------------------------------------- |
| `type`      | `https://js.idempot.dev/problems#body-nested-too-deeply`                      |
| `title`     | `Request body is nested too deeply`                                           |
| `detail`    | `The request body has too many nested levels. Send a body with fewer levels.` |
| `status`    | `400`                                                                         |
| `retryable` | `false`                                                                       |

The response also has `instance` and `idempotency_key`. The `type` has the same base as the error for an unavailable store, because the draft does not define this error. The function that makes the response is in `problem-json.js`. The package does not export it, because only the request flow uses it.

### 5. Properties for the contract, examples for the limits

A new file, `fingerprint.properties.test.js`, has these properties:

1. The order of keys and whitespace do not change the fingerprint.
2. Text and its UTF-8 bytes give the same fingerprint.
3. Two JSON values give the same fingerprint only if they are equal.
4. An excluded field at the root, or in an object at a generated path, gives the fingerprint of the body without the field.
5. The values of items that `$.items[*]` matches do not change the fingerprint, also with later entries for the same array. The number of items does.
6. A list of entries for the root and of JSONPaths never causes an error, for all JSON values. The JSONPaths include `$..length`, `$.*[0]`, a slice, a filter, and `$.*~`.
7. The order of the entries does not change the fingerprint.

For property 3, half of the pairs are a value and a copy with one change. Two independent values almost never differ in only one place. The test compares the values with `isDeepStrictEqual` from `node:util`, after `JSON.parse(JSON.stringify(value))`. It does not sort keys, because that would copy the rule from the source.

The names in generated JSONPaths come from a set without JSONPath syntax. The names for the root have no such limit, but do not start with `$.`.

The generators must give `length`, `__proto__` and names that look like an index often enough that each run includes them. The tests write `__proto__` as JSON text, because an assignment to it adds no key.

Number precision and nested levels have examples, because random values almost never reach them.

### 6. The first commit pins the current behavior

The new tests go in before the fixes and pass on the current code. They pin the wrong results. Each fix then changes the tests that it affects, so the diff of the tests shows the change in behavior.

## Risks / Trade-offs

- [Fingerprints change for some users at the upgrade] → Only a wildcard, a slice, a filter, or entries whose order had an effect can change a fingerprint. During a rolling upgrade, old and new instances also disagree on such a body. The commit message and the documentation say this.
- [A filter with a mistake that is not a syntax error, for example an unknown function, now excludes nothing without an error] → The documentation says that a filter that fails does not match.
- [A search with `$..` goes through all of the body, also through excluded fields] → A body with too many nested levels in an excluded field can get a `400`. The old code accepted it if the entry for that field came first. Only a body with some thousands of levels is affected.
- [A script expression such as `$.a[(@.length-1)]` still causes an error for an empty array] → The documentation says not to use it, and gives `$.a[-1:]`.
- [The runtime changes the text of the error] → The client gets a `500` again, as it does today. A test on Node and a test on Bun fail in that case.
- [The limit depends on the stack that is already in use] → The same body can get a `400` at one time and be accepted at a different time. No key is claimed for a `400`, so a retry is safe.
- [A `toJSON` method of the application never ends its recursion] → The client gets the `400`, although the application has the fault. This hides an error, but only for an application that fails on each such request.
