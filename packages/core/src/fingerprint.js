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
 * gives a fingerprint of its exact text, and `excludeFields` has no effect.
 * @param {string} body
 * @param {string[]} [excludeFields] - Fields that must not change the
 *   fingerprint: names of fields at the root, or JSONPaths that start with `$.`
 * @returns {Promise<string>}
 */
export async function generateFingerprint(body, excludeFields = []) {
  validateExcludeFields(excludeFields);
  const hasher = await getXXHash();

  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    return hasher.h64ToString(body);
  }

  // Exclude root-level fields
  let parsedObj;
  if (typeof parsed === "object" && parsed !== null) {
    parsedObj = parsed;
    const rootExclusions = excludeFields.filter((f) => f && !isJsonPath(f));
    for (const field of rootExclusions) {
      delete parsedObj[field];
    }
  }

  // Exclude nested fields via JSONPath
  const jsonPathExclusions = excludeFields.filter((f) => f && isJsonPath(f));
  for (const path of jsonPathExclusions) {
    JSONPath({
      path,
      json: parsed,
      callback: (value, type, payload) => {
        if (payload.parent && payload.parentProperty) {
          delete payload.parent[payload.parentProperty];
        }
      }
    });
  }

  // Normalize: sort keys
  const normalized = JSON.stringify(sortKeys(parsed));

  return hasher.h64ToString(normalized);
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
