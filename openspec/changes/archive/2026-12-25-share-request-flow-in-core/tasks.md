# Tasks

## 1. Pin the current behavior

Commit these tests before the code moves. They must pass on the current adapters. In all groups, run `pnpm test:container:exec pnpm test:verify-coverage` before each commit.

- [x] 1.1 In `packages/core/tests/framework-adapter-suite.js`, pin the full problem document and the exact `Content-Type` for a request without an `Accept` header. Also pin the exact `Content-Type` for `Accept: application/json` and `Accept: text/markdown`. Cover a missing key, an invalid key, a key in progress, a key with a different payload and a payload with a different key. Verify that the cases pass for all four adapters with `pnpm test:unit`.
- [x] 1.2 In the same suite, pin that a `GET` request with a key, and a `POST` request without an optional key, make no call to the store. Verify that the cases pass for all four adapters.
- [x] 1.3 In the same suite, pin the arguments of `lookup` and `startProcessing` for a custom `ttlMs` and for `excludeFields`. Verify that the cases pass for all four adapters.
- [x] 1.4 In the same suite, pin that the handler can read the request body after a successful claim. Verify that the case passes for all four adapters.
- [x] 1.5 In the Hono and Bun tests, pin that the adapter does not read the body if the key is invalid, if an optional key is missing, or if the method is not protected. Also pin that an error from the body stream reaches the framework. Verify with `pnpm test:unit`.
- [x] 1.6 In the Express tests, pin that a problem response uses the `json spaces` setting. In the Fastify tests, pin that a `preSerialization` hook gets the problem object. Verify with `pnpm test:unit`.
- [x] 1.7 In the Hono and Bun tests, use a store with a delayed `complete`, and pin that the response waits for it. Verify that the test fails if the `await` is removed.
- [x] 1.8 In the Express and Fastify tests, pin the fingerprint for a string body, a falsy JSON body, and a body that no parser read yet. Verify that the test fails if the string conversion is removed.
- [x] 1.9 In the Express and Fastify tests, pin the stored value of a repeated header other than `Set-Cookie`: an array in Express and a string in Fastify. Verify with `pnpm test:unit`.
- [x] 1.10 Pin the behavior that the review of this group found without tests. Verify that each test fails if the behavior changes.
  - In the shared suite, an empty key gets the full `400` document. If the key is optional, it also gets a `400`, and the store gets no call.
  - In the shared suite, a lost claim gets the full `409` document, for a record in progress and for no record.
  - In the Hono and Bun tests, the fingerprint for a text body, an empty body and `false`.
  - In the Bun tests, an error from the handler reaches the caller and is not saved, and the handler gets the URL, the method and the headers of the request.
- [x] 1.11 In the shared suite, pin what the client gets if the response cannot be prepared for the store: the response in Express and Fastify, and an error in Hono and Bun. Commit this test before group 3. The commits of tasks 3.1 and 3.2 change the expected value for their adapter.
- [x] 1.12 In the Fastify tests, pin that a header value that cannot be converted to a string does not stop the process. Commit this test before task 4.2, and verify that it fails if the error leaves the callback.
- [x] 1.13 In the Express tests, pin that a later body parser gets the body of a request that passes through, if earlier middleware listens for the body. Commit this test before task 4.1, and verify that it fails if the adapter always uses `await`.
- [x] 1.14 In the Express tests, pin that a replay works if the application replaces the global `Promise`. Commit this test before task 4.1, and verify that it fails if the adapter finds the promise with `instanceof`.

## 2. Add the request flow to core

- [x] 2.1 Write the interface comments of `createRequestFlow`, `begin` and the outcome types in `packages/core/src/request-flow.js`, then the code, as in decisions 1 to 4 of the design. Verify with `packages/core/tests/request-flow.test.js`, which must cover:
  - each outcome, and each problem response in the three formats
  - the option errors and their order: a missing store, then `excludeFields`, then the other options
  - a lost claim with a record in progress, a complete record, a record that cannot be replayed, a record with a different payload, and no record
  - a failure of each store method
  - a response that `prepareStoredResponse` cannot convert: `complete` logs the error and does not reject
  - no call to `readBody` before the key is valid, and one call after that
  - a `readBody` that rejects
- [x] 2.2 Add `./request-flow` to the export map of `packages/core/package.json`, and to the `paths` in `tsconfig.source.json`, `tsconfig.lint.json` and `tests/monorepo/declarations.test.js`. Import the module through the subpath in its unit tests. Verify with `pnpm check:types` and `pnpm lint`. These do not find a wrong `types` target, so also compile a file that imports the subpath with `NodeNext` and without `paths`, after `pnpm build`.
- [x] 2.3 Add the decision to "Key Design Decisions" in `ARCHITECTURE.md`, and add the module to its directory tree and its core section. Change "Adding a New Framework Adapter" to start from the request flow. Verify that the text gives the reason, names KTD5 as replaced and gives the rule for adapters.
- [x] 2.4 In `docs/reference/core.md` and `packages/core/README.md`, say that the subpath is internal. In `docs/reference/core.md`, replace the Hono example with a link to `request-flow.js`. Verify with `pnpm docs:build`.
- [x] 2.5 Commit tasks 2.1 to 2.4 with the type `feat(core)`, because core needs a release. Verify that `pnpm test:container:exec pnpm test:verify-coverage` reports 100% before the commit.
- [x] 2.6 Change `begin` to give an outcome without a promise if it does not need the body, as in decision 1 of the design. Verify with a unit test for each such outcome, and with the Express adapter of task 4.1. Commit with the type `fix(core)`, because core needs a release before task 4.1.

## 3. Move Hono and Bun

Start after the release of core from group 2 is on npm. Verify with `npm view @idempot/core exports`. Commit each adapter in groups 3 and 4 with the type `refactor`.

- [x] 3.1 Change `packages/frameworks/hono/index.js` to use the request flow, and delete its copy. Verify that the Hono tests pass without edits, except the expected value of task 1.11, that the file awaits `complete`, and that it obeys the rule for adapters in the goals of the design.
- [x] 3.2 Do the same for `packages/frameworks/bun/index.js`. Verify in the same way, and with `pnpm test:bun`.

## 4. Move Express and Fastify

- [x] 4.1 Start after the release of core from task 2.6 is on npm. Change `packages/frameworks/express/index.js` to use the request flow, and delete its copy. Before the change, pin in the Express tests that a request that passes through calls the next middleware immediately. Verify that the Express tests pass without edits, including the disconnect tests, that a failed save causes no unhandled rejection, and that the file obeys the rule for adapters in the goals of the design.
- [x] 4.2 Do the same for `packages/frameworks/fastify/index.js`, and keep `sendCachedResponse`, but give it the prepared response. Verify with the Fastify tests, including the replays with hooks and the disconnect tests.
- [x] 4.3 Remove the status paragraph from "Request Flow in Core" in `ARCHITECTURE.md`, because no adapter has a copy now. Correct the comments and the documentation that describe the flow as part of an adapter. This includes the comment on `IDEMPOTENCY_KEY_PROCESSING_MESSAGE` in `packages/core/src/validation.js`. It also includes the statements in `ARCHITECTURE.md` and `packages/core/src/resilience.js` that the adapters log a failed `complete`. Find them with `git grep` for "adapter" and "middleware", and verify that no statement contradicts the new decision.

## 5. Check the complete change

- [x] 5.1 Run `pnpm test:container:exec pnpm verify`, `pnpm test:integration` and `pnpm bench:smoke`. Verify that all pass, and that the coverage gate reports 100%.
- [x] 5.2 For each adapter commit in groups 3 and 4, compare the tests with the parent commit. Verify that the move changed no expected value, except the value of task 1.11 for Hono and Bun.
- [x] 5.3 Compare the responses with sections 2.1, 2.6 and 2.7 of `SPEC.md`. Verify that the proposal still names each deviation.

## Workflow follow-up

- After approval from the maintainer, add a comment to #382 with a link to the decision and to this design.
- If #154 is still open, rebase it on the request flow.
- Update tasks 2.1 to 2.4 of the change `replay-header-allowlist`.
- Archive the change on the last branch of the stack, then run `openspec list`.
