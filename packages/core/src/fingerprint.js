import { isUtf8 } from "node:buffer";
import xxhash from "xxhash-wasm";
import { JSONPath } from "jsonpath-plus";
import { isJsonPath, validateExcludeFields } from "./validation.js";

/** @typedef {import("xxhash-wasm").XXHashAPI} XXHashAPI */

/** @type {XXHashAPI | null} */
let xxhashInstance = null;

/**
 * @returns {Promise<XXHashAPI>}
 */
async function getXXHash() {
  if (!xxhashInstance) {
    xxhashInstance = await xxhash();
  }
  return xxhashInstance;
}

/**
 * Makes the fingerprint that identifies the payload of a request. For a JSON
 * body, the order of the object keys has no effect. A body that is not JSON
 * gives a fingerprint of its exact text, or of its exact bytes if it is not valid
 * UTF-8, and `excludeFields` has no effect. Text and its UTF-8 bytes give the
 * same fingerprint.
 * @param {string | ArrayBuffer | Uint8Array} body
 * @param {string[]} [excludeFields] - Fields that must not change the
 *   fingerprint: names of fields at the root, or JSONPaths that start with `$.`.
 *   For an array item that a JSONPath matches, only the value has no effect.
 * @returns {Promise<string>}
 */
export async function generateFingerprint(body, excludeFields = []) {
  validateExcludeFields(excludeFields);
  const hasher = await getXXHash();

  let text = body;
  if (typeof text !== "string") {
    const bytes = new Uint8Array(text);
    if (!isUtf8(bytes)) {
      // As text, different bytes can become the same replacement characters.
      return hasher.h64Raw(bytes).toString(16).padStart(16, "0");
    }
    text = new TextDecoder().decode(bytes);
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return hasher.h64ToString(text);
  }

  deleteExcludedFields(parsed, excludeFields);

  // Normalize: sort keys
  const normalized = JSON.stringify(sortKeys(parsed));

  return hasher.h64ToString(normalized);
}

/**
 * Deletes the fields and the array items that `excludeFields` matches. An
 * excluded item leaves a hole, which becomes `null` in JSON, so the number of
 * items still has an effect.
 * @param {any} body - A parsed JSON body, which this function changes
 * @param {string[]} excludeFields
 */
function deleteExcludedFields(body, excludeFields) {
  if (typeof body !== "object" || body === null) {
    return;
  }

  const entries = excludeFields.filter(Boolean);
  const paths = entries.filter(isJsonPath);
  /**
   * @param {"parent" | "parentProperty"} resultType
   * @returns {any[]}
   */
  const search = (resultType) =>
    paths.flatMap((path) =>
      JSONPath({
        path,
        json: body,
        resultType,
        // A filter such as `@.id==1` fails on an item that is `null`.
        ignoreEvalErrors: true
      })
    );
  // Find all matches before the first deletion: JSONPath fails on a hole. One
  // search with the result type "all" also makes the path of each match, which
  // takes seconds for a small body with many nested matches.
  const parents = search("parent");
  const properties = search("parentProperty");

  for (const field of entries) {
    if (!isJsonPath(field)) {
      Reflect.deleteProperty(body, field);
    }
  }
  parents.forEach((parent, i) => {
    // The parent of a character is a string. The root, and a match of `~`,
    // have no property.
    if (typeof parent === "object" && properties[i] !== null) {
      // `delete` throws for the `length` of an array.
      Reflect.deleteProperty(parent, properties[i]);
    }
  });
}

/**
 * @param {any} obj
 * @returns {any}
 */
function sortKeys(obj) {
  if (obj === null || typeof obj !== "object") {
    return obj;
  }

  if (Array.isArray(obj)) {
    return obj.map(sortKeys);
  }

  /** @type {Record<string, any>} */
  const sorted = Object.create(null);
  for (const key of Object.keys(obj).sort()) {
    sorted[key] = sortKeys(obj[key]);
  }
  return sorted;
}
