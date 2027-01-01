#!/usr/bin/env node
/**
 * Self-check for the scripts of `pnpm test:mutation`. A small program replaces
 * Stryker, so that the check takes only some seconds.
 *
 * Run via `pnpm test:mutation-script`.
 */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { NAMED_PARTS } from "./mutation-parts.js";
import { findScope, isInTarget, PACKAGES, TARGETS } from "./mutation-scope.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CORE = "packages/core/src/a.js";
const FIVE_LINES = "one\ntwo\nthree\nfour\nfive\n";

// A git hook and `git rebase --exec` can set GIT_DIR. Git then ignores the
// working directory, and the tests change the repository of the developer.
for (const name of Object.keys(process.env)) {
  if (name.startsWith("GIT_")) {
    delete process.env[name];
  }
}

const directories = [];
after(() => {
  for (const directory of directories) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function temporaryDirectory() {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "mutation-")));
  directories.push(directory);
  return directory;
}

/**
 * Write files below a directory.
 * @param {string} root
 * @param {Record<string, string>} files contents by relative path
 */
function writeFiles(root, files) {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

/**
 * Make a repository whose first commit is `origin/main`.
 * @param {Record<string, string>} files
 */
function createRepository(files) {
  const root = temporaryDirectory();
  const git = (...args) => execFileSync("git", args, { cwd: root });
  const commit = () => {
    git("add", ".");
    git("-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "change");
  };
  git("init", "--quiet");
  git("config", "user.name", "test");
  git("config", "user.email", "test@example.com");
  writeFiles(root, files);
  commit();
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  return { root, git, commit };
}

/** The mutate patterns of each package in scope */
const patterns = ({ packages }) =>
  Object.fromEntries(packages.map((entry) => [entry.directory, entry.mutate]));

test("scope - has committed, uncommitted and untracked changes", () => {
  const { root, commit } = createRepository({
    [CORE]: FIVE_LINES,
    "packages/frameworks/express/index.js": FIVE_LINES
  });
  writeFiles(root, { [CORE]: "one\nTWO\nthree\nfour\nfive\n" });
  commit();
  writeFiles(root, {
    [CORE]: "one\nTWO\nthree\nFOUR\nFIVE\n",
    "packages/frameworks/express/index.js": "ONE\ntwo\nthree\nfour\nfive\n",
    "packages/core/src/new.js": "new\n"
  });

  assert.deepEqual(patterns(findScope(root)), {
    "packages/core": [`${CORE}:2-2`, `${CORE}:4-5`, "packages/core/src/new.js"],
    "packages/frameworks/express": ["packages/frameworks/express/index.js:1-1"]
  });
});

test("scope - does not have commits that only origin/main has", () => {
  const { root, git, commit } = createRepository({ [CORE]: FIVE_LINES });
  git("switch", "--quiet", "-c", "feature");
  writeFiles(root, { [CORE]: "one\ntwo\nthree\nfour\nFIVE\n" });
  commit();
  git("switch", "--quiet", "-c", "upstream", "origin/main");
  writeFiles(root, { [CORE]: "ONE\ntwo\nthree\nfour\nfive\n" });
  commit();
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("switch", "--quiet", "feature");

  assert.deepEqual(patterns(findScope(root)), {
    "packages/core": [`${CORE}:5-5`]
  });
});

test("scope - has no lines for deleted lines and files", () => {
  const { root, commit } = createRepository({
    [CORE]: FIVE_LINES,
    "packages/core/src/deleted.js": "gone\n"
  });
  writeFiles(root, { [CORE]: "one\nfour\nfive\n" });
  rmSync(join(root, "packages/core/src/deleted.js"));
  commit();

  assert.deepEqual(patterns(findScope(root)), { "packages/core": [] });
});

test("scope - has only the changed lines of a renamed file", () => {
  const { root, git, commit } = createRepository({ [CORE]: FIVE_LINES });
  git("mv", CORE, "packages/core/src/b.js");
  writeFiles(root, {
    "packages/core/src/b.js": "one\ntwo\nTHREE\nfour\nfive\n"
  });
  commit();

  assert.deepEqual(patterns(findScope(root)), {
    "packages/core": ["packages/core/src/b.js:3-3"]
  });
});

test("scope - permits the deletion of a package that is not in the table", () => {
  const { root } = createRepository({
    [CORE]: FIVE_LINES,
    "packages/stores/removed/index.js": FIVE_LINES
  });
  rmSync(join(root, "packages/stores/removed"), { recursive: true });

  assert.deepEqual(findScope(root).packages, []);
});

test("scope - does not depend on the diff options of the user", (t) => {
  const file = "packages/core/src/é a.js";
  const { root, git } = createRepository({ [file]: FIVE_LINES });
  git("config", "color.diff", "always");
  git("config", "core.quotePath", "true");
  git("config", "diff.external", "true");
  git("config", "diff.interHunkContext", "9");
  git("config", "diff.noprefix", "true");
  git("config", "diff.relative", "true");
  git("config", "diff.renames", "false");
  process.env.GIT_DIFF_OPTS = "--unified=3";
  t.after(() => delete process.env.GIT_DIFF_OPTS);
  writeFiles(root, { [file]: "++ b/x\ntwo\nthree\nFOUR\nfive\n" });

  assert.deepEqual(patterns(findScope(root)), {
    "packages/core": [`${file}:1-1`, `${file}:4-4`]
  });
});

test("setup - does not change the repository that runs the tests", () => {
  const { root, git } = createRepository({ [CORE]: FIVE_LINES });
  git("config", "user.name", "owner");
  const state = () => [
    readFileSync(join(root, ".git/config"), "utf8"),
    git("for-each-ref").toString()
  ];
  const before = state();

  const { status, stdout } = spawnSync(
    process.execPath,
    [
      "--test-name-pattern",
      "scope - has committed",
      fileURLToPath(import.meta.url)
    ],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_DIR: join(root, ".git"),
        GIT_INDEX_FILE: join(root, ".git/index"),
        NODE_TEST_CONTEXT: undefined
      }
    }
  );

  assert.deepEqual(state(), before);
  assert.equal(status, 0, stdout);
});

test("scope - does not have files that git ignores", () => {
  const { root } = createRepository({
    [CORE]: FIVE_LINES,
    ".gitignore": "dist/\n"
  });
  writeFiles(root, { "packages/core/dist/a.js": "built\n" });

  assert.deepEqual(findScope(root).packages, []);
});

test("scope - does not have tests, type checks and other files", () => {
  const { root } = createRepository({ [CORE]: FIVE_LINES });
  writeFiles(root, {
    "docs/a.js": "docs\n",
    "packages/core/README.md": "readme\n",
    "packages/core/tests/a.test.js": "test\n",
    "packages/core/tests/suite.js": "suite\n",
    "packages/frameworks/hono/hono.test.js": "test\n",
    "packages/frameworks/hono/type-check.js": "types\n"
  });

  assert.deepEqual(findScope(root).packages, []);
});

test("scope - fails without origin/main", () => {
  const { root, git } = createRepository({ [CORE]: FIVE_LINES });
  git("update-ref", "-d", "refs/remotes/origin/main");

  assert.throws(() => findScope(root), /origin\/main/);
});

test("scope - fails for a package that is not in the table", () => {
  const { root } = createRepository({ [CORE]: FIVE_LINES });
  writeFiles(root, { "packages/stores/unknown/index.js": "new\n" });

  assert.throws(() => findScope(root), /packages\/stores\/unknown\/index\.js/);
});

test("scope - has all lines of a path, and not the changed lines", () => {
  const { root } = createRepository({
    [CORE]: FIVE_LINES,
    "packages/stores/sqlite/index.js": FIVE_LINES
  });
  writeFiles(root, { [CORE]: "changed\n" });

  assert.deepEqual(
    patterns(findScope(root, ["packages/stores/sqlite/index.js"])),
    { "packages/stores/sqlite": ["packages/stores/sqlite/index.js"] }
  );
});

for (const path of [
  "packages/core/src/absent.js",
  "packages/core/src",
  "packages/core/tests/a.test.js",
  "docs/a.js",
  "../outside.js"
]) {
  test(`scope - fails for the path ${path}`, () => {
    const { root } = createRepository({
      [CORE]: FIVE_LINES,
      "packages/core/tests/a.test.js": "test\n",
      "docs/a.js": "docs\n"
    });

    assert.throws(
      () => findScope(root, [path]),
      (error) => error.message.includes(path)
    );
  });
}

test("table - has each package of the repository", () => {
  const manifests = execFileSync(
    "git",
    [
      "ls-files",
      "--cached",
      "--others",
      "--exclude-standard",
      "packages/**/package.json"
    ],
    { cwd: ROOT, encoding: "utf8" }
  );

  assert.deepEqual(
    Object.keys(PACKAGES).sort(),
    manifests.trim().split("\n").map(dirname).sort()
  );
});

for (const store of ["mysql", "postgres", "redis"]) {
  test(`table - has a note about the integration tests of ${store}`, () => {
    assert.match(PACKAGES[`packages/stores/${store}`].note, /integration/);
  });
}

/** Run the command in this repository. */
const runCommand = (...args) =>
  spawnSync(
    process.execPath,
    [join(ROOT, "scripts/mutation-test.js"), ...args],
    {
      cwd: ROOT,
      encoding: "utf8"
    }
  );

test("command - skips the Bun SQL store with the reason and code 0", () => {
  const { status, stdout } = runCommand("packages/stores/bun-sql/index.js");

  assert.match(stdout, /packages\/stores\/bun-sql: skipped.*Bun/);
  assert.equal(status, 0);
});

test("command - names a path that is not package source", () => {
  const { status, stderr } = runCommand("README.md");

  assert.match(stderr, /README\.md/);
  assert.equal(status, 1);
});

/**
 * Make a repository with the command and a replacement of Stryker, which
 * records its environment and does what the `STUB_` variables say.
 */
function createCommandRepository() {
  const stryker = "node_modules/@stryker-mutator";
  const repository = createRepository({
    ".gitignore": "node_modules/\nreports/\n.stryker-tmp/\nstub.json\n",
    "package.json": '{ "type": "module" }',
    [CORE]: FIVE_LINES,
    "packages/stores/mysql/index.js": FIVE_LINES,
    ...Object.fromEntries(
      readdirSync(join(ROOT, "scripts"))
        .filter((name) => /^mutation-.*(?<!\.test)\.js$/.test(name))
        .map((name) => [
          `scripts/${name}`,
          readFileSync(join(ROOT, "scripts", name), "utf8")
        ])
    ),
    [`${stryker}/tap-runner/package.json`]: '{ "exports": "./index.js" }',
    [`${stryker}/tap-runner/index.js`]: "",
    [`${stryker}/core/package.json`]:
      '{ "type": "module", "exports": { "./package.json": "./package.json" } }',
    [`${stryker}/core/bin/stryker.js`]: `
      import { spawn } from "node:child_process";
      import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
      const { mutate, tap, tempDirName, jsonReporter, timeoutMS } = JSON.parse(
        readFileSync(process.argv[3], "utf8")
      );
      const { STUB_CODE, STUB_FILES, STUB_HANGS, STUB_STATUSES = "" } =
        process.env;
      let testProcess;
      if (STUB_HANGS) {
        mkdirSync(tempDirName + "/sandbox", { recursive: true });
        testProcess = spawn(process.execPath, [
          "-e",
          "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"
        ]);
        process.on("SIGTERM", () => process.exit(143));
        setInterval(() => {}, 1000);
      }
      const mutants = STUB_STATUSES.split(",")
        .filter(Boolean)
        .map((status) => ({ status }));
      writeFileSync(
        jsonReporter.fileName,
        JSON.stringify({
          files: STUB_FILES ? JSON.parse(STUB_FILES) : { a: { mutants } }
        })
      );
      writeFileSync(
        "stub.json",
        JSON.stringify({
          mutate,
          testFiles: tap.testFiles,
          timeoutMS,
          env: process.env,
          testProcess: testProcess?.pid
        })
      );
      if (!STUB_HANGS) process.exit(Number(STUB_CODE ?? 0));
    `
  });
  const command = [join(repository.root, "scripts/mutation-test.js")];
  return {
    ...repository,
    command,
    run: (environment = {}, ...args) =>
      spawnSync(process.execPath, [...command, ...args], {
        encoding: "utf8",
        env: { ...process.env, ...environment }
      }),
    recorded: () =>
      JSON.parse(readFileSync(join(repository.root, "stub.json"), "utf8"))
  };
}

test("command - counts the mutants that survive and exits with code 0", () => {
  const { root, run } = createCommandRepository();
  writeFiles(root, { [CORE]: "ONE\n" });

  const { status, stdout } = run({
    STUB_STATUSES: "Killed,Timeout,Survived,NoCoverage,RuntimeError"
  });

  assert.match(stdout, /core: 5 mutants, 2 not detected, 1 with an error\./);
  assert.equal(status, 0);
  assert.equal(existsSync(join(root, "reports/mutation/core.json")), true);
  assert.deepEqual(readdirSync(join(root, ".stryker-tmp")), []);
});

test("command - exits with the code of a failed run, without a report", () => {
  const { root, run } = createCommandRepository();
  run({}, CORE);

  const { status, stdout } = run(
    { STUB_CODE: "3" },
    CORE,
    "packages/stores/mysql/index.js"
  );

  assert.match(stdout, /core: failed with code 3/);
  assert.equal(status, 3);
  assert.equal(existsSync(join(root, "reports/mutation/core.json")), false);
});

test("command - runs the property tests of the package last", () => {
  const { root, run, recorded } = createCommandRepository();
  writeFiles(root, {
    "packages/core/tests/a.properties.test.js": "test\n",
    "packages/core/tests/a.test.js": "test\n",
    "packages/core/z.test.js": "test\n",
    "packages/core/node_modules/b/b.test.js": "test\n",
    "packages/stores/mysql/mysql.test.js": "test\n"
  });

  run({}, CORE);

  assert.deepEqual(recorded().testFiles, [
    "packages/core/tests/a.test.js",
    "packages/core/z.test.js",
    "packages/core/tests/a.properties.test.js"
  ]);
});

test("command - gives no tap options to Stryker", () => {
  const { run, recorded } = createCommandRepository();

  run({ TAP_GREP: "none" }, CORE);

  assert.equal("TAP_GREP" in recorded().env, false);
});

test("command - shows the note of a store without mutants", () => {
  const { run } = createCommandRepository();

  const { stdout } = run({}, "packages/stores/mysql/index.js");

  assert.match(stdout, /mysql: no mutants in scope/);
  assert.match(stdout, /mysql: .*integration tests did not run/);
});

test("command - does not start Stryker for deleted lines", () => {
  const { root, run } = createCommandRepository();
  writeFiles(root, { [CORE]: "one\n" });

  const { status, stdout } = run();

  assert.match(stdout, /core: no mutants in scope/);
  assert.equal(status, 0);
  assert.equal(existsSync(join(root, "stub.json")), false);
});

test("command - states that no package source changed", () => {
  const { status, stdout } = createCommandRepository().run();

  assert.match(stdout, /No package source changed/);
  assert.equal(status, 0);
});

test("command - removes the sandbox and the test processes after a signal", async () => {
  const { root, command, recorded } = createCommandRepository();
  const child = spawn(process.execPath, [...command, CORE], {
    env: { ...process.env, STUB_HANGS: "yes" },
    stdio: "ignore"
  });
  const exit = once(child, "exit");
  while (!existsSync(join(root, "stub.json"))) {
    await setTimeout(20);
  }
  await setTimeout(200);
  child.kill("SIGTERM");

  assert.deepEqual(await exit, [143, null]);
  assert.deepEqual(readdirSync(join(root, ".stryker-tmp")), []);
  await setTimeout(200);
  assert.throws(() => process.kill(recorded().testProcess, 0), {
    code: "ESRCH"
  });
});

const LIMITS = "scripts/mutation-survivor-limits.json";
const OTHER_CORE = "packages/core/src/b.js";
const REDIS = "packages/stores/redis/index.js";
const addRedis = ({ root }) => writeFiles(root, { [REDIS]: FIVE_LINES });

/** A mutant as it is in the report of Stryker */
const mutant = (status, line, statusReason) => ({
  status,
  statusReason,
  mutatorName: "BooleanLiteral",
  replacement: `replacement${line}`,
  location: { start: { line, column: 3 }, end: { line, column: 9 } }
});
const survivors = (count) =>
  Array.from({ length: count }, (_, index) => mutant("Survived", index + 11));
const tapError = (code) =>
  `Error running file "a.test.js". Tap process exited with code ${code}. To reproduce it yourself, use the following command:`;

/**
 * Run the command for protected files.
 * @param {object} options
 * @param {unknown} options.limits The content of the list.
 * @param {Record<string, object[]>} [options.mutants] The mutants of each file
 *   in the report.
 * @param {string[]} [options.args]
 * @param {(repository: ReturnType<typeof createCommandRepository>) => void} [options.prepare]
 */
function runProtected({ limits, mutants = {}, args = [], prepare }) {
  const repository = createCommandRepository();
  writeFiles(repository.root, {
    [LIMITS]: typeof limits === "string" ? limits : JSON.stringify(limits),
    [OTHER_CORE]: FIVE_LINES
  });
  prepare?.(repository);
  const files = Object.fromEntries(
    Object.entries(mutants).map(([file, list]) => [file, { mutants: list }])
  );
  const { status, stdout, stderr } = repository.run(
    { STUB_FILES: JSON.stringify(files) },
    "--protected",
    ...args
  );
  return {
    status,
    output: stdout + stderr,
    started: existsSync(join(repository.root, "stub.json")),
    recorded: repository.recorded
  };
}

test("protected - passes with as many survivors as the limit", () => {
  const { status, output, recorded } = runProtected({
    limits: { [CORE]: 2 },
    mutants: { [CORE]: [mutant("Killed", 1), ...survivors(2)] }
  });

  assert.match(output, /src\/a\.js: 2 survivors, limit 2/);
  assert.equal(status, 0);
  assert.deepEqual(recorded().mutate, [CORE]);
  assert.equal(recorded().timeoutMS, 20_000);
});

test("protected - fails for one more survivor and names each one", () => {
  const { status, output } = runProtected({
    limits: { [CORE]: 1 },
    mutants: { [CORE]: [mutant("Killed", 1), ...survivors(2)] }
  });

  assert.match(output, /src\/a\.js: failed, 2 survivors, limit 1/);
  assert.match(output, /src\/a\.js:11:3 .*replacement11/);
  assert.match(output, /src\/a\.js:12:3 .*replacement12/);
  assert.doesNotMatch(output, /replacement1$/m);
  assert.equal(status, 1);
});

test("protected - fails for one survivor fewer and gives the new limit", () => {
  const { status, output } = runProtected({
    limits: { [CORE]: 3 },
    mutants: { [CORE]: survivors(2) }
  });

  assert.match(output, /src\/a\.js: failed, 2 survivors, limit 3/);
  assert.match(output, /Change the limit .* to 2/);
  assert.equal(status, 1);
});

test("protected - counts a mutant without coverage as a survivor", () => {
  const { status, output } = runProtected({
    limits: { [CORE]: 0 },
    mutants: { [CORE]: [mutant("NoCoverage", 7)] }
  });

  assert.match(output, /src\/a\.js:7:3 .*replacement7/);
  assert.equal(status, 1);
});

test("protected - accepts timeouts and shows those by the clock", () => {
  const { status, output } = runProtected({
    limits: { [CORE]: 0 },
    mutants: {
      [CORE]: [
        mutant("Timeout", 7),
        mutant("Timeout", 8, "Hit limit reached (1556144/1556100)")
      ]
    }
  });

  assert.match(output, /src\/a\.js: 0 survivors, limit 0, 2 timeouts/);
  assert.match(output, /src\/a\.js:7:3 .*clock/);
  assert.doesNotMatch(output, /src\/a\.js:8:3/);
  assert.equal(status, 0);
});

for (const code of [1, 13]) {
  test(`protected - accepts a test file that exits with code ${code}`, () => {
    const { status, output } = runProtected({
      limits: { [CORE]: 0 },
      mutants: { [CORE]: [mutant("RuntimeError", 7, tapError(code))] }
    });

    assert.match(output, /src\/a\.js: 0 survivors, limit 0, .*1 error/);
    assert.equal(status, 0);
  });
}

for (const [name, status, reason] of [
  ["a test process that a signal stops", "RuntimeError", tapError(null)],
  ["a test process with a different code", "RuntimeError", tapError(2)],
  [
    "a test runner that crashes",
    "RuntimeError",
    `Test runner crashed. Stderr: ${tapError(1)}`
  ],
  ["an error without a reason", "RuntimeError", undefined],
  ["a compile error", "CompileError", "invalid"],
  ["a mutant that did not run", "Pending", undefined],
  ["an unknown status", "New", undefined],
  ["an ignored mutant", "Ignored", "Ignored because of a comment"]
]) {
  test(`protected - fails for ${name}`, () => {
    const result = runProtected({
      limits: { [CORE]: 1 },
      mutants: { [CORE]: [mutant(status, 7, reason)] }
    });

    assert.match(result.output, new RegExp(`src/a\\.js:7:3 .*${status}`));
    if (reason) {
      assert.ok(result.output.includes(reason));
    }
    // The number of survivors is not known.
    assert.doesNotMatch(result.output, /Change the limit/);
    assert.equal(result.status, 1);
  });
}

test("protected - reports each file of a package separately", () => {
  const { status, output } = runProtected({
    limits: { [CORE]: 1, [OTHER_CORE]: 1 },
    mutants: { [CORE]: survivors(2), [OTHER_CORE]: [] }
  });

  assert.match(output, /src\/a\.js: failed, 2 survivors, limit 1/);
  assert.match(output, /src\/b\.js: failed, .*no mutant/);
  assert.equal(status, 1);
});

test("protected - does not add up the survivors of two files", () => {
  const { status, output } = runProtected({
    limits: { [CORE]: 1, [OTHER_CORE]: 1 },
    mutants: {
      [CORE]: survivors(2),
      [OTHER_CORE]: [mutant("Killed", 1)]
    }
  });

  assert.match(output, /src\/a\.js: failed, 2 survivors, limit 1/);
  assert.match(output, /src\/b\.js: failed, 0 survivors, limit 1/);
  assert.equal(status, 1);
});

test("protected - does not hide a failed file behind one that passes", () => {
  const { status, output } = runProtected({
    limits: { [CORE]: 0, [OTHER_CORE]: 1 },
    mutants: { [CORE]: survivors(1), [OTHER_CORE]: survivors(1) }
  });

  assert.match(output, /src\/a\.js: failed/);
  assert.match(output, /src\/b\.js: 1 survivor, limit 1/);
  assert.equal(status, 1);
});

test("protected - fails for a file without mutants", () => {
  const { status, output } = runProtected({ limits: { [CORE]: 0 } });

  assert.match(output, /src\/a\.js: failed, .*no mutant/);
  assert.equal(status, 1);
});

test("protected - fails for an absent file", () => {
  const { status, output, started } = runProtected({
    limits: { "packages/core/src/absent.js": 0 }
  });

  assert.match(output, /src\/absent\.js/);
  assert.equal(status, 1);
  assert.equal(started, false);
});

test("protected - fails for a file in a package that is skipped", () => {
  const file = "packages/stores/bun-sql/index.js";
  const { status, output } = runProtected({
    limits: { [file]: 0 },
    prepare: ({ root }) => writeFiles(root, { [file]: FIVE_LINES })
  });

  assert.match(output, /bun-sql\/index\.js: failed, .*Bun/);
  assert.equal(status, 1);
});

for (const limit of [-1, 1.5, "1", null]) {
  test(`protected - fails for the limit ${JSON.stringify(limit)}`, () => {
    const { status, output, started } = runProtected({
      limits: { [CORE]: limit }
    });

    assert.match(output, /src\/a\.js.*whole number/);
    assert.equal(status, 1);
    assert.equal(started, false);
  });
}

for (const content of ["{", "[]", "null"]) {
  test(`protected - fails for a list with the content ${content}`, () => {
    const { status, output, started } = runProtected({ limits: content });

    assert.match(output, /mutation-survivor-limits\.json/);
    assert.equal(status, 1);
    assert.equal(started, false);
  });
}

test("protected - accepts an empty list without origin/main", () => {
  const { status, output, started } = runProtected({
    limits: {},
    prepare: ({ root, git }) => {
      git("update-ref", "-d", "refs/remotes/origin/main");
      writeFiles(root, { [CORE]: "changed\n" });
    }
  });

  assert.match(output, /No file is protected/);
  assert.equal(status, 0);
  assert.equal(started, false);
});

test("protected - tests only the files of the folder", () => {
  const { status, output, recorded } = runProtected({
    limits: { [CORE]: 0, [REDIS]: 1 },
    mutants: { [CORE]: survivors(1), [REDIS]: survivors(1) },
    args: ["stores"],
    prepare: addRedis
  });

  assert.match(output, /redis\/index\.js: 1 survivor, limit 1/);
  assert.doesNotMatch(output, /src\/a\.js/);
  assert.deepEqual(recorded().mutate, [REDIS]);
  assert.equal(status, 0);
});

test("protected - tests the files of all folders without a name", () => {
  const { status, output } = runProtected({
    limits: { [CORE]: 1, [REDIS]: 1 },
    mutants: { [CORE]: survivors(1), [REDIS]: survivors(1) },
    prepare: addRedis
  });

  assert.match(output, /src\/a\.js: 1 survivor, limit 1/);
  assert.match(output, /redis\/index\.js: 1 survivor, limit 1/);
  assert.equal(status, 0);
});

test("protected - accepts a folder without a protected file", () => {
  const { status, output, started } = runProtected({
    limits: { [CORE]: 0 },
    args: ["stores"]
  });

  assert.match(output, /No file in stores is protected/);
  assert.equal(status, 0);
  assert.equal(started, false);
});

for (const limits of [{ [CORE]: 0 }, {}]) {
  test(`protected - fails for an unknown folder with the list ${JSON.stringify(limits)}`, () => {
    const { status, output, started } = runProtected({
      limits,
      args: ["store"]
    });

    assert.match(output, /store is not a folder.*core, .*frameworks, stores/);
    assert.equal(status, 1);
    assert.equal(started, false);
  });
}

const [[PART_1], [PART_2]] = NAMED_PARTS.core;
const addNamedFiles = ({ root }) =>
  writeFiles(root, { [PART_1]: FIVE_LINES, [PART_2]: FIVE_LINES });

test("protected - tests only the files of the part", () => {
  const { status, output, recorded } = runProtected({
    limits: { [PART_1]: 1, [PART_2]: 0, [CORE]: 0 },
    mutants: {
      [PART_1]: survivors(1),
      [PART_2]: survivors(1),
      [CORE]: survivors(1)
    },
    args: ["core/1"],
    prepare: addNamedFiles
  });

  assert.ok(output.includes(`${PART_1}: 1 survivor, limit 1`));
  assert.ok(!output.includes(PART_2));
  assert.deepEqual(recorded().mutate, [PART_1]);
  assert.equal(status, 0);
});

test("protected - tests a file that no part names in the last part", () => {
  const { status, recorded } = runProtected({
    limits: { [PART_1]: 0, [PART_2]: 0, [CORE]: 1 },
    mutants: { [CORE]: survivors(1) },
    args: [`core/${NAMED_PARTS.core.length + 1}`],
    prepare: addNamedFiles
  });

  assert.deepEqual(recorded().mutate, [CORE]);
  assert.equal(status, 0);
});

test("protected - tests all parts with the name of the folder", () => {
  const { recorded } = runProtected({
    limits: { [PART_1]: 0, [PART_2]: 0, [CORE]: 0, [REDIS]: 0 },
    args: ["core"],
    prepare: (repository) => {
      addNamedFiles(repository);
      addRedis(repository);
    }
  });

  assert.deepEqual(recorded().mutate, [PART_1, PART_2, CORE]);
});

test("protected - accepts a part without a protected file", () => {
  const { status, output, started } = runProtected({
    limits: { [CORE]: 0 },
    args: ["core/1"]
  });

  assert.match(output, /No file in core\/1 is protected/);
  assert.equal(status, 0);
  assert.equal(started, false);
});

for (const part of ["core/0", "core/4", "core/", "core/1/1", "stores/1"]) {
  test(`protected - fails for the part ${part}`, () => {
    const { status, output, started } = runProtected({
      limits: { [CORE]: 0 },
      args: [part]
    });

    assert.ok(output.includes(`${part} is not a folder`));
    assert.match(output, /core, core\/1, core\/2, core\/3, frameworks, stores/);
    assert.equal(status, 1);
    assert.equal(started, false);
  });
}

test("protected - fails for an absent file in a different part", () => {
  const { status, output, started } = runProtected({
    limits: { [PART_1]: 0, [PART_2]: 0 },
    args: ["core/1"],
    prepare: ({ root }) => writeFiles(root, { [PART_1]: FIVE_LINES })
  });

  assert.ok(output.includes(PART_2));
  assert.equal(status, 1);
  assert.equal(started, false);
});

test("parts - name each file one time, and only files with a limit", () => {
  const limits = JSON.parse(readFileSync(join(ROOT, LIMITS), "utf8"));

  for (const [folder, parts] of Object.entries(NAMED_PARTS)) {
    const files = parts.flat();
    assert.deepEqual(files, [...new Set(files)]);
    assert.deepEqual(
      files.filter(
        (file) => !(file in limits && file.startsWith(`packages/${folder}/`))
      ),
      []
    );
  }
});

test("protected - fails for more than one folder", () => {
  const { status, output, started } = runProtected({
    limits: { [CORE]: 0 },
    args: ["core", "stores"]
  });

  assert.match(output, /--protected accepts only one folder/);
  assert.equal(status, 1);
  assert.equal(started, false);
});

for (const [name, file, limit] of [
  ["a limit that is not valid", CORE, -1],
  ["an absent file", "packages/core/src/absent.js", 0],
  ["a file outside packages", "scripts/mutation-test.js", 0]
]) {
  test(`protected - fails for ${name} in a different folder`, () => {
    const { status, output, started } = runProtected({
      limits: { [file]: limit, [REDIS]: 0 },
      args: ["stores"],
      prepare: addRedis
    });

    assert.ok(output.includes(file));
    assert.equal(status, 1);
    assert.equal(started, false);
  });
}

test("protected - reports a skipped package only for its folder", () => {
  const file = "packages/stores/bun-sql/index.js";
  const run = (folder) =>
    runProtected({
      limits: { [CORE]: 0, [file]: 0 },
      mutants: { [CORE]: [mutant("Killed", 1)] },
      args: [folder],
      prepare: ({ root }) => writeFiles(root, { [file]: FIVE_LINES })
    });

  const core = run("core");
  assert.doesNotMatch(core.output, /bun-sql/);
  assert.equal(core.status, 0);
  const stores = run("stores");
  assert.match(stores.output, /bun-sql\/index\.js: failed, .*Bun/);
  assert.equal(stores.status, 1);
});

test("protected - shows the note of a store with a fake client", () => {
  const { output } = runProtected({
    limits: { [REDIS]: 0 },
    mutants: { [REDIS]: [mutant("Killed", 1)] },
    prepare: addRedis
  });

  assert.match(output, /stores\/redis: .*integration tests did not run/);
});

test("protected - names the files if Stryker fails", () => {
  const repository = createCommandRepository();
  writeFiles(repository.root, { [LIMITS]: JSON.stringify({ [CORE]: 0 }) });

  const { status, stdout } = repository.run({ STUB_CODE: "3" }, "--protected");

  assert.match(stdout, /src\/a\.js: failed, .*Stryker failed with code 3/);
  assert.equal(status, 3);
});

test("link step - fails without the path of the checkout", () => {
  const { status, stderr } = spawnSync(
    process.execPath,
    [join(ROOT, "scripts/link-mutation-sandbox.js")],
    {
      cwd: temporaryDirectory(),
      encoding: "utf8",
      env: { ...process.env, MUTATION_CHECKOUT: "" }
    }
  );

  assert.match(stderr, /MUTATION_CHECKOUT is not set/);
  assert.equal(status, 1);
});

test("link step - links workspace packages to the sandbox", () => {
  const checkout = temporaryDirectory();
  const installed = temporaryDirectory();
  const sandbox = join(checkout, ".stryker-tmp/1/sandbox");
  const adapter = "packages/frameworks/hono";
  writeFiles(installed, { "hono/index.js": "", "scoped/index.js": "" });
  writeFiles(checkout, { "packages/core/index.js": "checkout" });
  writeFiles(sandbox, {
    "packages/core/index.js": "sandbox",
    [`${adapter}/index.js`]: ""
  });
  const modules = join(checkout, adapter, "node_modules");
  mkdirSync(join(modules, "@idempot"), { recursive: true });
  mkdirSync(join(modules, "@scope"));
  mkdirSync(join(modules, ".bin"));
  symlinkSync(join(checkout, "packages/core"), join(modules, "@idempot/core"));
  mkdirSync(join(checkout, "node_modules/@idempot"), { recursive: true });
  symlinkSync(
    join(checkout, "packages/core"),
    join(checkout, "node_modules/@idempot/core")
  );
  symlinkSync(join(installed, "hono"), join(modules, "hono"));
  symlinkSync(join(installed, "scoped"), join(modules, "@scope/scoped"));

  execFileSync(
    process.execPath,
    [join(ROOT, "scripts/link-mutation-sandbox.js")],
    { cwd: sandbox, env: { ...process.env, MUTATION_CHECKOUT: checkout } }
  );

  const linked = join(sandbox, adapter, "node_modules");
  assert.equal(
    readFileSync(join(linked, "@idempot/core/index.js"), "utf8"),
    "sandbox"
  );
  assert.equal(
    readFileSync(join(sandbox, "node_modules/@idempot/core/index.js"), "utf8"),
    "sandbox"
  );
  assert.equal(realpathSync(join(linked, "hono")), join(installed, "hono"));
  assert.equal(
    realpathSync(join(linked, "@scope/scoped")),
    join(installed, "scoped")
  );
});

test("limits - has each file of core that has mutants", () => {
  const limits = JSON.parse(readFileSync(join(ROOT, LIMITS), "utf8"));
  const files = readdirSync(join(ROOT, "packages/core/src"), {
    recursive: true
  }).filter((file) => file.endsWith(".js"));

  // These two files have only exports and types, so they have no mutants.
  assert.deepEqual(
    files.filter((file) => !(`packages/core/src/${file}` in limits)).sort(),
    ["index.js", "store/interface.js"]
  );
});

/** The targets that need a job: a folder only if it has no parts */
const JOBS = TARGETS.filter((target) => !TARGETS.includes(`${target}/1`));

test("CI - has one job for each protected file", () => {
  const limits = JSON.parse(readFileSync(join(ROOT, LIMITS), "utf8"));

  for (const file of Object.keys(limits)) {
    const jobs = JOBS.filter((job) => isInTarget(file, job));
    assert.equal(jobs.length, 1, `${file} is in the jobs [${jobs}]`);
  }
});

test("CI - tests each folder and each part in a mutation job", () => {
  const workflow = readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8");
  const [job] = /^ {2}mutation:\n(?:(?: {3,}.*)?\n)+/m.exec(workflow) ?? [];
  assert.ok(job, "ci.yml has no mutation job");

  // The matrix has no other key, because `exclude` can remove a target.
  const [, targets] =
    /^ {6}matrix:\n {8}target: \[(.*)\]\n {4}\S/m.exec(job) ?? [];
  assert.ok(targets, "the matrix is not only a list of targets in one line");
  assert.deepEqual(targets.split(", ").sort(), JOBS.toSorted());
  assert.match(
    job,
    /^ {8}run: pnpm run test:mutation:protected \$\{\{ matrix\.target \}\}$/m
  );
});
