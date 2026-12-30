#!/usr/bin/env node
/**
 * Show which changes to package source the unit tests do not detect.
 *
 *   pnpm test:mutation                  the lines that differ from origin/main
 *   pnpm test:mutation <file> [...]     all lines of these files
 *
 * Mutants that survive do not change the exit code. See docs/testing.md.
 */
import { spawn } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { constants } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { findScope } from "./mutation-scope.js";

/** @typedef {import("./mutation-scope.js").PackageScope} PackageScope */

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const reports = "reports/mutation";
const strykerPackage = import.meta
  .resolve("@stryker-mutator/core/package.json");
/** The files of this run: the configurations, the new reports and the sandbox */
const workspace = `.stryker-tmp/${process.pid}`;

/** @type {import("node:child_process").ChildProcess | undefined} */
let stryker;
/** @type {NodeJS.Signals | undefined} */
let interruption;

for (const signal of /** @type {const} */ (["SIGHUP", "SIGINT", "SIGTERM"])) {
  process.on(signal, () => {
    interruption = signal;
    signalStryker(signal);
  });
}

/**
 * Send a signal to Stryker and to all processes that it started.
 * @param {NodeJS.Signals} signal
 */
function signalStryker(signal) {
  if (stryker?.pid === undefined) {
    return;
  }
  try {
    process.kill(-stryker.pid, signal);
  } catch (error) {
    // No process is left. macOS gives EPERM if one of them is still a zombie.
    const { code } = /** @type {NodeJS.ErrnoException} */ (error);
    if (code !== "ESRCH" && code !== "EPERM") {
      throw error;
    }
  }
}

/**
 * @param {PackageScope} scope
 * @param {string} report The path of the JSON report.
 * @returns {object}
 */
function strykerConfiguration({ directory, mutate }, report) {
  return {
    mutate,
    testRunner: "tap",
    // Stryker looks for a bare name next to itself, in the store of pnpm.
    plugins: [import.meta.resolve("@stryker-mutator/tap-runner")],
    tap: {
      testFiles: [
        `${directory}/*.test.js`,
        `${directory}/!(node_modules)/**/*.test.js`
      ]
    },
    symlinkNodeModules: false,
    buildCommand: "node scripts/link-mutation-sandbox.js",
    ignorePatterns: ["/.*", "/bench", "/docs", "/openspec", "/reports"],
    tempDirName: workspace,
    cleanTempDir: "always",
    reporters: ["clear-text", "json"],
    clearTextReporter: { reportTests: false },
    jsonReporter: { fileName: report }
  };
}

/**
 * @param {string} configuration The path of the configuration.
 * @returns {Promise<number>} The exit code.
 */
async function runStryker(configuration) {
  // A filter such as TAP_GREP skips tests, and then their mutants survive.
  const environment = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith("TAP_"))
  );
  // In a process group of its own, no test can outlive an interrupted run.
  const child = spawn(
    process.execPath,
    [
      fileURLToPath(new URL("bin/stryker.js", strykerPackage)),
      "run",
      configuration
    ],
    {
      cwd: root,
      detached: true,
      env: { ...environment, MUTATION_CHECKOUT: root },
      stdio: ["ignore", "inherit", "inherit"]
    }
  );
  stryker = child;
  const code = await new Promise((settle, reject) => {
    child.on("error", reject);
    child.on("exit", settle);
  });
  signalStryker("SIGKILL");
  stryker = undefined;
  return code ?? 1;
}

/**
 * @param {string} report The path of a JSON report.
 * @returns {string}
 */
function summarize(report) {
  /** @type {{files: Record<string, {mutants: {status: string}[]}>}} */
  const { files } = JSON.parse(readFileSync(join(root, report), "utf8"));
  const statuses = Object.values(files).flatMap(({ mutants }) =>
    mutants.map(({ status }) => status)
  );
  if (statuses.length === 0) {
    return "no mutants in scope.";
  }
  const count = (/** @type {string[]} */ ...names) =>
    statuses.filter((status) => names.includes(status)).length;
  const errors = count("RuntimeError", "CompileError");
  return (
    `${statuses.length} mutants, ${count("Survived", "NoCoverage")} not detected` +
    (errors > 0 ? `, ${errors} with an error.` : ".")
  );
}

/**
 * @param {PackageScope} scope
 * @returns {Promise<{code: number, summary: string}>}
 */
async function testPackage(scope) {
  if (scope.mutate.length === 0) {
    return { code: 0, summary: "no mutants in scope." };
  }
  const name = scope.directory.replace("packages/", "").replaceAll("/", "-");
  const configuration = `${workspace}/${name}.config.json`;
  const newReport = `${workspace}/${name}.json`;
  const report = `${reports}/${name}.json`;
  mkdirSync(join(root, workspace), { recursive: true });
  mkdirSync(join(root, reports), { recursive: true });
  rmSync(join(root, report), { force: true });
  writeFileSync(
    join(root, configuration),
    JSON.stringify(strykerConfiguration(scope, newReport), null, 2)
  );
  const code = await runStryker(configuration);
  if (code !== 0) {
    return { code, summary: `failed with code ${code}.` };
  }
  copyFileSync(join(root, newReport), join(root, report));
  return { code, summary: `${summarize(newReport)} Report: ${report}` };
}

/**
 * @param {string[]} paths
 * @returns {Promise<number>} The exit code.
 */
async function main(paths) {
  const { base, packages } = findScope(root, paths);
  if (base) {
    console.log(`Changes since ${base.slice(0, 7)}, the merge base with main`);
  }
  if (packages.length === 0) {
    console.log("No package source changed.");
  }
  let exitCode = 0;
  const lines = [];
  for (const scope of packages) {
    if (scope.skip) {
      lines.push(`${scope.directory}: skipped, ${scope.skip}`);
      continue;
    }
    const { code, summary } = await testPackage(scope);
    if (interruption) {
      return 128 + constants.signals[interruption];
    }
    exitCode = Math.max(exitCode, code);
    lines.push(`${scope.directory}: ${summary}`);
    if (scope.note) {
      lines.push(`${scope.directory}: ${scope.note}`);
    }
  }
  console.log(lines.join("\n"));
  return exitCode;
}

try {
  process.exitCode = await main(
    process.argv.slice(2).filter((argument) => argument !== "--")
  );
} catch (error) {
  console.error(/** @type {Error} */ (error).message);
  process.exitCode = 1;
} finally {
  rmSync(join(root, workspace), {
    recursive: true,
    force: true,
    maxRetries: 3
  });
}
