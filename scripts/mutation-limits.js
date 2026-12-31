import { readFileSync } from "node:fs";
import { join } from "node:path";

const LIMITS = "scripts/mutation-survivor-limits.json";

/**
 * A mutant in the report of Stryker.
 * @typedef {object} Mutant
 * @property {string} status
 * @property {string} [statusReason]
 * @property {string} mutatorName
 * @property {string} [replacement]
 * @property {{start: {line: number, column: number}}} location
 */

/** @typedef {"survivor" | "detected" | "clock timeout" | "error" | "unknown"} Result */

/**
 * Read the protected files and the number of survivors that each one has.
 * @param {string} root The root of the repository.
 * @returns {Record<string, number>} The limits by the path from the root.
 * @throws {Error} If the list or a limit is not valid.
 */
export function readLimits(root) {
  const content = readFileSync(join(root, LIMITS), "utf8");
  /** @type {unknown} */
  let limits;
  try {
    limits = JSON.parse(content);
  } catch (error) {
    throw new Error(`${LIMITS} is not valid JSON.`, { cause: error });
  }
  if (typeof limits !== "object" || limits === null || Array.isArray(limits)) {
    throw new Error(`${LIMITS} is not an object of files and limits.`);
  }
  for (const [file, limit] of Object.entries(limits)) {
    if (!Number.isInteger(limit) || limit < 0) {
      throw new Error(
        `The limit of ${file} in ${LIMITS} is not a whole number of 0 or more.`
      );
    }
  }
  return /** @type {Record<string, number>} */ (limits);
}

/**
 * Compare the survivors of a protected file with its limit. More survivors,
 * fewer survivors and a mutant without a clear result are all a failure.
 * @param {string} file
 * @param {number} limit
 * @param {Mutant[]} mutants All mutants of the file.
 * @returns {{passed: boolean, lines: string[]}} `lines` is the text for the
 *   author.
 */
export function checkLimit(file, limit, mutants) {
  if (mutants.length === 0) {
    return {
      passed: false,
      lines: [`${file}: failed, the report has no mutant of this file.`]
    };
  }
  const results = mutants.map((mutant) => ({
    mutant,
    result: classify(mutant)
  }));
  const select = (/** @type {Result} */ wanted) =>
    results
      .filter(({ result }) => result === wanted)
      .map(({ mutant }) => mutant);
  const describe = (/** @type {Mutant} */ mutant) =>
    describeMutant(file, mutant);

  const survivors = select("survivor");
  const unknown = select("unknown");
  const timeouts = mutants.filter(({ status }) => status === "Timeout");
  const passed = survivors.length === limit && unknown.length === 0;
  const counts = [
    count(survivors.length, "survivor"),
    `limit ${limit}`,
    count(timeouts.length, "timeout"),
    count(select("error").length, "error")
  ].join(", ");

  const lines = [`${file}: ${passed ? "" : "failed, "}${counts}.`];
  if (survivors.length > limit) {
    lines.push(...survivors.map((mutant) => `  ${describe(mutant)} survived`));
  } else if (survivors.length < limit && unknown.length === 0) {
    lines.push(`  Change the limit in ${LIMITS} to ${survivors.length}.`);
  }
  lines.push(
    ...unknown.map(
      (mutant) =>
        `  ${describe(mutant)} has no clear result: ${mutant.status}. ${mutant.statusReason ?? ""}`
    ),
    ...select("clock timeout").map(
      (mutant) => `  ${describe(mutant)} timed out by the clock`
    )
  );
  return { passed, lines };
}

/**
 * @param {Mutant} mutant
 * @returns {Result}
 */
function classify({ status, statusReason = "" }) {
  switch (status) {
    case "Survived":
    case "NoCoverage":
      return "survivor";
    case "Killed":
      return "detected";
    case "Timeout":
      return statusReason.startsWith("Hit limit reached")
        ? "detected"
        : "clock timeout";
    case "RuntimeError":
      // The mutant stopped the test file before it gave a result: with code 1,
      // or with code 13 if a top-level await never settles. For another code or
      // a crash of Stryker, the mutant is possibly not the cause.
      return /^Error running file "[^"]*"\. Tap process exited with code (1|13)\. /.test(
        statusReason
      )
        ? "error"
        : "unknown";
    default:
      return "unknown";
  }
}

/**
 * @param {string} file
 * @param {Mutant} mutant
 * @returns {string} The location and the change, on one line.
 */
function describeMutant(file, { location, mutatorName, replacement = "" }) {
  const { line, column } = location.start;
  return `${file}:${line}:${column} ${mutatorName}: ${replacement.replace(/\s+/g, " ")}`;
}

/**
 * @param {number} number
 * @param {string} noun
 * @returns {string}
 */
function count(number, noun) {
  return `${number} ${noun}${number === 1 ? "" : "s"}`;
}
