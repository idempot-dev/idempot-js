/**
 * The parts of a folder, for folders that take too long for one CI job. The
 * parts take approximately the same time, which the number of mutants does not
 * predict. The folder has one more part, with all files that are not here.
 * @type {Record<string, string[][]>}
 */
export const NAMED_PARTS = {
  core: [
    [
      "packages/core/src/content-negotiation.js",
      "packages/core/src/failure-log.js",
      "packages/core/src/store-setup.js",
      "packages/core/src/validation.js"
    ],
    [
      "packages/core/src/capture-web-response.js",
      "packages/core/src/errors.js",
      "packages/core/src/parsed-body.js",
      "packages/core/src/problem-json.js",
      "packages/core/src/request-flow.js",
      "packages/core/src/sql-store.js",
      "packages/core/src/to-loggable.js"
    ]
  ]
};
