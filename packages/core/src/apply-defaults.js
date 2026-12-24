/**
 * Fills in the default of each option that is missing or `undefined`.
 * Unknown options stay in the result, so that the validation can reject them.
 * @template {Record<string, any>} T
 * @param {T} defaults
 * @param {Partial<T>} [options]
 * @returns {T}
 */
export function applyDefaults(defaults, options) {
  /** @type {Record<string, any>} */
  const merged = { ...defaults, ...options };
  for (const name of Object.keys(defaults)) {
    if (merged[name] === undefined) {
      merged[name] = defaults[name];
    }
  }
  return /** @type {T} */ (merged);
}
