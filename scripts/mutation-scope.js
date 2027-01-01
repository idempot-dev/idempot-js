import { execFileSync } from "node:child_process";
import { statSync } from "node:fs";
import { relative, resolve } from "node:path";
import { NAMED_PARTS } from "./mutation-parts.js";

const BASE = "origin/main";

const FAKE_CLIENT_NOTE =
  "the unit tests use a fake client. The integration tests did not run and can detect more faults.";

/**
 * The packages of the workspace. An entry with `skip` gives the reason why
 * Stryker cannot run its tests. A `note` gives a limit of the result.
 * @type {Record<string, {skip?: string, note?: string}>}
 */
export const PACKAGES = {
  "packages/core": {},
  "packages/frameworks/bun": {},
  "packages/frameworks/express": {},
  "packages/frameworks/fastify": {},
  "packages/frameworks/hono": {},
  "packages/stores/bun-sql": { skip: "only Bun can run its tests." },
  "packages/stores/mysql": { note: FAKE_CLIENT_NOTE },
  "packages/stores/postgres": { note: FAKE_CLIENT_NOTE },
  "packages/stores/redis": { note: FAKE_CLIENT_NOTE },
  "packages/stores/sqlite": {}
};

/** The folders in `packages/` that contain the packages. */
const FOLDERS = [
  ...new Set(Object.keys(PACKAGES).map((directory) => directory.split("/")[1]))
];

/**
 * The names that select protected files: each folder, and each part of a folder
 * that has parts, such as `core/1`. CI has a job for each part, and for each
 * folder without parts.
 */
export const TARGETS = FOLDERS.flatMap((folder) => {
  const named = NAMED_PARTS[folder];
  const parts = named ? [...named.keys(), named.length] : [];
  return [folder, ...parts.map((index) => `${folder}/${index + 1}`)];
});

/**
 * @param {string} file The path from the root.
 * @param {string} target One of `TARGETS`.
 * @returns {boolean}
 */
export function isInTarget(file, target) {
  const [folder, part] = target.split("/");
  if (!file.startsWith(`packages/${folder}/`)) {
    return false;
  }
  if (part === undefined) {
    return true;
  }
  const named = NAMED_PARTS[folder];
  const index = named.findIndex((files) => files.includes(file));
  return Number(part) === (index === -1 ? named.length : index) + 1;
}

/**
 * @typedef {object} PackageScope
 * @property {string} directory The directory of the package, from the root.
 * @property {string[]} mutate Files, or files with a line range, for Stryker.
 *   Empty if the change only deletes lines.
 * @property {string} [skip]
 * @property {string} [note]
 */

/**
 * @typedef {object} SourceChange
 * @property {string} file
 * @property {string[]} mutate As in `PackageScope`.
 */

/**
 * @param {string} path
 * @returns {boolean}
 */
function isPackageSource(path) {
  return (
    /^packages\/.+\.js$/.test(path) &&
    !/\/tests\/|\.test\.js$|\/type-check\.js$/.test(path)
  );
}

/**
 * Find the package source to mutate: the given files, or else the lines that
 * differ between the working tree and the merge base with `origin/main`.
 * @param {string} root The root of the repository.
 * @param {string[]} [paths] Source files, from the root.
 * @returns {{base?: string, packages: PackageScope[]}} `base` is the merge
 *   base, if the scope depends on it.
 * @throws {Error} If a path is not package source, if a package is not in
 *   `PACKAGES`, or if there is no merge base.
 */
export function findScope(root, paths = []) {
  if (paths.length > 0) {
    return {
      packages: groupByPackage(
        paths.map((path) => wholeFile(sourceFile(root, path)))
      )
    };
  }
  const base = findMergeBase(root);
  return {
    base,
    packages: groupByPackage([
      ...changedLines(root, base),
      ...untrackedFiles(root)
    ])
  };
}

/**
 * @param {string} root
 * @param {string} path
 * @returns {string} The path from the root.
 */
function sourceFile(root, path) {
  const absolute = resolve(root, path);
  const file = relative(root, absolute);
  if (
    !isPackageSource(file) ||
    !statSync(absolute, { throwIfNoEntry: false })?.isFile()
  ) {
    throw new Error(`${path} is not a source file of a package.`);
  }
  return file;
}

/**
 * @param {string} file
 * @returns {SourceChange}
 */
function wholeFile(file) {
  return { file, mutate: [file] };
}

/**
 * @param {SourceChange[]} changes
 * @returns {PackageScope[]}
 */
function groupByPackage(changes) {
  const directories = Object.keys(PACKAGES);
  /** @type {Map<string, PackageScope>} */
  const scopes = new Map();
  for (const { file, mutate } of changes) {
    const directory = directories.find((name) => file.startsWith(`${name}/`));
    if (directory) {
      const scope = scopes.get(directory) ?? {
        directory,
        mutate: [],
        ...PACKAGES[directory]
      };
      scope.mutate.push(...mutate);
      scopes.set(directory, scope);
    } else if (mutate.length > 0) {
      throw new Error(
        `${file} is in a package that scripts/mutation-scope.js does not list.`
      );
    }
  }
  return [...scopes.values()];
}

/**
 * @param {string} root
 * @param {string[]} args
 * @returns {string}
 */
function git(root, args) {
  return execFileSync("git", ["-c", "core.quotePath=false", ...args], {
    cwd: root,
    encoding: "utf8",
    // This variable has priority over --unified.
    env: { ...process.env, GIT_DIFF_OPTS: "" },
    maxBuffer: Infinity,
    stdio: ["ignore", "pipe", "pipe"]
  });
}

/**
 * @param {string} root
 * @returns {string}
 */
function findMergeBase(root) {
  try {
    return git(root, ["merge-base", BASE, "HEAD"]).trim();
  } catch (error) {
    throw new Error(
      `There is no merge base with ${BASE}. Run \`git fetch origin main\`.`,
      { cause: error }
    );
  }
}

/**
 * @param {string} root
 * @param {string} base
 * @returns {SourceChange[]} The changes to files that git tracks.
 */
function changedLines(root, base) {
  // Without a second commit, git compares with the working tree. The options
  // override the configuration of the user.
  const diff = git(root, [
    "diff",
    "--unified=0",
    "--inter-hunk-context=0",
    "--find-renames",
    "--no-color",
    "--no-ext-diff",
    "--no-relative",
    "--src-prefix=a/",
    "--dst-prefix=b/",
    base,
    "--",
    "packages"
  ]);
  // Each line of content starts with "+", "-" or "\\", so only a header of git
  // can start with "diff" or "@@".
  return diff.split(/^diff --git /m).flatMap((section) => {
    // A deleted file has a name only on the old side.
    const file = (/^\+\+\+ b\/(.*?)\t?$/m.exec(section) ??
      /^--- a\/(.*?)\t?$/m.exec(section))?.[1];
    if (!file || !isPackageSource(file)) {
      return [];
    }
    const mutate = [...section.matchAll(/^@@ -\S+ \+(\d+)(?:,(\d+))? @@/gm)]
      .map(([, start, count = "1"]) => ({
        start: Number(start),
        count: Number(count)
      }))
      .filter(({ count }) => count > 0)
      .map(({ start, count }) => `${file}:${start}-${start + count - 1}`);
    return [{ file, mutate }];
  });
}

/**
 * @param {string} root
 * @returns {SourceChange[]}
 */
function untrackedFiles(root) {
  return git(root, [
    "ls-files",
    "--others",
    "--exclude-standard",
    "--",
    "packages"
  ])
    .split("\n")
    .filter(isPackageSource)
    .map(wholeFile);
}
