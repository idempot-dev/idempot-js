import { test } from "tap";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import ts from "typescript";

const rootDir = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const frameworks = ["bun", "express", "fastify", "hono"];

const consumer = (framework) => `
  import { idempotency } from ${JSON.stringify(
    join(rootDir, "packages/frameworks", framework, "index.js")
  )};
  const { circuit } = idempotency(/** @type {any} */ ({}));

  /** @type {boolean[]} */
  export const states = [circuit.opened, circuit.closed, circuit.halfOpen];
  /** @type {number[]} */
  export const counts = [circuit.stats.fires, circuit.status.stats.failures];

  circuit.on("open", () => {}).once("halfOpen", () => {}).off("close", () => {});

  circuit.unknownMember;
  /** @type {string} */
  export const state = circuit.status;
`;

test("the adapters declare the type of the circuit property", async (t) => {
  const dir = t.testdir(
    Object.fromEntries(
      frameworks.map((name) => [`${name}.mjs`, consumer(name)])
    )
  );
  const files = frameworks.map((name) => join(dir, `${name}.mjs`));

  // One program for all adapters, because each program takes seconds to load.
  // It reads the JSDoc from the source, because CI runs the tests without a
  // build.
  const program = ts.createProgram(files, {
    allowJs: true,
    checkJs: true,
    noEmit: true,
    strict: true,
    skipLibCheck: true,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    types: [],
    paths: {
      "@idempot/core": [join(rootDir, "packages/core/src/index.js")],
      "@idempot/core/request-flow": [
        join(rootDir, "packages/core/src/request-flow.js")
      ]
    }
  });

  for (const file of files) {
    const errors = program
      .getSemanticDiagnostics(program.getSourceFile(file))
      .map(({ messageText }) =>
        ts.flattenDiagnosticMessageText(messageText, "\n")
      );
    t.equal(errors.length, 2, `${file}: only the two incorrect uses fail`);
    t.match(errors[0], /'unknownMember' does not exist/);
    t.match(errors[1], /not assignable to type 'string'/);
  }
});
