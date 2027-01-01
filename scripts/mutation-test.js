#!/usr/bin/env node
/**
 * Show which changes to package source the unit tests do not detect.
 *
 *   pnpm test:mutation                  the lines that differ from origin/main
 *   pnpm test:mutation <file> [...]     all lines of these files
 *   pnpm test:mutation:protected        all lines of the protected files
 *   pnpm test:mutation:protected <target>
 *                                       only those in this folder of packages/,
 *                                       or in this part of it, such as core/1
 *
 * Only for protected files, the mutants that survive can change the exit code.
 * See docs/testing.md.
 */
import { execFileSync, spawn } from "node:child_process";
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
import { checkLimit, readLimits } from "./mutation-limits.js";
import { findScope, isInTarget, TARGETS } from "./mutation-scope.js";

/** @typedef {import("./mutation-scope.js").PackageScope} PackageScope */
/** @typedef {import("./mutation-limits.js").Mutant} Mutant */
/** @typedef {Record<string, {mutants: Mutant[]}>} ReportFiles */

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const reports = "reports/mutation";
const strykerPackage = import.meta
  .resolve("@stryker-mutator/core/package.json");
/** The files of this run: the configurations, the new reports and the sandbox */
const workspace = `.stryker-tmp/${process.pid}`;
/**
 * A timeout can hide a survivor, so protected files get more time than the
 * default of Stryker, which is 5 seconds.
 */
const PROTECTED_TIMEOUT_MS = 20_000;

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
 * List the tests of a package. Stryker stops at the first test that fails, so
 * the property tests, which take seconds, come last. The tap runner keeps the
 * order of paths, but not the order of the files that match a pattern.
 * @param {string} directory
 * @returns {string[]}
 */
function listTestFiles(directory) {
  const files = execFileSync(
    "git",
    [
      "ls-files",
      "-z",
      "--cached",
      "--others",
      "--exclude-standard",
      "--",
      `${directory}/*.test.js`
    ],
    { cwd: root, encoding: "utf8" }
  )
    .split("\0")
    .filter(Boolean);
  const isPropertyTest = (/** @type {string} */ file) =>
    file.endsWith(".properties.test.js");
  return [
    ...files.filter((file) => !isPropertyTest(file)),
    ...files.filter(isPropertyTest)
  ];
}

/**
 * @param {PackageScope} scope
 * @param {string} report The path of the JSON report.
 * @param {number} [timeoutMS] Without it, the default of Stryker applies.
 * @returns {object}
 */
function strykerConfiguration({ directory, mutate }, report, timeoutMS) {
  return {
    mutate,
    timeoutMS,
    testRunner: "tap",
    // Stryker looks for a bare name next to itself, in the store of pnpm.
    plugins: [import.meta.resolve("@stryker-mutator/tap-runner")],
    tap: {
      testFiles: listTestFiles(directory)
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
 * @param {ReportFiles} files
 * @returns {string}
 */
function summarize(files) {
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
 * @param {number} [timeoutMS]
 * @returns {Promise<{code: number, summary: string, files?: ReportFiles}>}
 *   `files` is absent if Stryker did not run or failed.
 */
async function testPackage(scope, timeoutMS) {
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
    JSON.stringify(strykerConfiguration(scope, newReport, timeoutMS), null, 2)
  );
  const code = await runStryker(configuration);
  if (code !== 0) {
    return { code, summary: `failed with code ${code}.` };
  }
  copyFileSync(join(root, newReport), join(root, report));
  /** @type {{files: ReportFiles}} */
  const { files } = JSON.parse(readFileSync(join(root, newReport), "utf8"));
  return { code, summary: `${summarize(files)} Report: ${report}`, files };
}

/**
 * Find the protected files. An entry that is not valid is an error for each
 * target, because it can belong to no target and then no CI job reports it.
 * @param {string[]} files All protected files.
 * @param {string} [target] Without it, the scope has all files.
 * @returns {PackageScope[]}
 */
function findProtectedScope(files, target) {
  // Without paths, `findScope` finds the changed lines.
  const packages = files.length > 0 ? findScope(root, files).packages : [];
  if (!target) {
    return packages;
  }
  return packages
    .map((scope) => ({
      ...scope,
      mutate: scope.mutate.filter((file) => isInTarget(file, target))
    }))
    .filter(({ mutate }) => mutate.length > 0);
}

/**
 * Test all lines of the protected files, and compare each file with its limit.
 * @param {string} [target] One of `TARGETS`. Without it, all files.
 * @returns {Promise<number>} The exit code.
 */
async function testProtectedFiles(target) {
  const limits = readLimits(root);
  const packages = findProtectedScope(Object.keys(limits), target);
  if (packages.length === 0) {
    console.log(`No file ${target ? `in ${target} ` : ""}is protected.`);
    return 0;
  }
  let exitCode = 0;
  const lines = [];
  for (const scope of packages) {
    const result = await testProtectedPackage(scope, limits);
    if (interruption) {
      return 128 + constants.signals[interruption];
    }
    exitCode = Math.max(exitCode, result.code);
    lines.push(...result.lines);
  }
  console.log(lines.join("\n"));
  return exitCode;
}

/**
 * @param {PackageScope} scope The protected files of one package.
 * @param {Record<string, number>} limits
 * @returns {Promise<{code: number, lines: string[]}>} `lines` has the result
 *   of each file.
 */
async function testProtectedPackage(scope, limits) {
  const failAll = (/** @type {string} */ reason) =>
    scope.mutate.map((file) => `${file}: failed, ${reason}`);
  if (scope.skip) {
    return { code: 1, lines: failAll(scope.skip) };
  }
  const { code, summary, files } = await testPackage(
    scope,
    PROTECTED_TIMEOUT_MS
  );
  if (!files) {
    return { code, lines: failAll(`because Stryker ${summary}`) };
  }
  const checks = scope.mutate.map((file) =>
    checkLimit(file, limits[file], files[file]?.mutants ?? [])
  );
  return {
    code: checks.every(({ passed }) => passed) ? 0 : 1,
    lines: [
      `${scope.directory}: ${summary}`,
      ...(scope.note ? [`${scope.directory}: ${scope.note}`] : []),
      ...checks.flatMap(({ lines }) => lines)
    ]
  };
}

/**
 * Test the changed lines or the given files, for information.
 * @param {string[]} paths
 * @returns {Promise<number>} The exit code.
 */
async function testFiles(paths) {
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

/**
 * @param {string[]} args
 * @returns {Promise<number>} The exit code.
 */
async function main(args) {
  if (!args.includes("--protected")) {
    return testFiles(args);
  }
  const [target, ...others] = args.filter((arg) => arg !== "--protected");
  if (others.length > 0) {
    throw new Error("--protected accepts only one folder or part.");
  }
  if (target !== undefined && !TARGETS.includes(target)) {
    throw new Error(
      `${target} is not a folder with a package or a part of one. Use one of: ${TARGETS.join(", ")}.`
    );
  }
  return testProtectedFiles(target);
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
