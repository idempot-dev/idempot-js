/**
 * HTTP Content Negotiation for RFC 9457 responses
 * @module content-negotiation
 */

export const MARKDOWN_FORMAT = "text/markdown";

export const SUPPORTED_FORMATS = [
  "application/problem+json",
  "application/json",
  MARKDOWN_FORMAT
];

/**
 * Parse Accept header into sorted list of media types with q-values
 * @param {string} acceptHeader - The Accept header value
 * @returns {Array<{type: string, q: number}>} Sorted by q descending. The types
 *   are in lower case. A type with `q: 0` is not acceptable to the client.
 */
export function parseAcceptHeader(acceptHeader) {
  if (!acceptHeader || acceptHeader.trim() === "") {
    return [];
  }

  const types = acceptHeader.split(",").map((part) => {
    const [type, ...params] = part.trim().split(";");
    const typeClean = type.trim().toLowerCase();

    // Parse q-value, default to 1.0
    let q = 1;
    for (const param of params) {
      const [key, value] = param.trim().split("=");
      if (key.trim().toLowerCase() === "q" && value) {
        const qValue = parseFloat(value.trim());
        if (!isNaN(qValue) && qValue >= 0 && qValue <= 1) {
          q = qValue;
        }
      }
    }

    return { type: typeClean, q };
  });

  // Sort by q descending
  return types.sort((a, b) => b.q - a.q);
}

/**
 * The media ranges that match a format, most specific first
 * @param {string} format
 * @returns {string[]}
 */
function rangesFor(format) {
  return [format, `${format.split("/")[0]}/*`, "*/*"];
}

/**
 * Select the response format with the rules of RFC 9110, section 12.5.1: the
 * most specific media range that matches a format gives its weight.
 * @param {string} acceptHeader - The Accept header value
 * @returns {string} The default, if the client accepts no supported format
 */
export function selectResponseFormat(acceptHeader) {
  const accepted = parseAcceptHeader(acceptHeader);
  const weights = SUPPORTED_FORMATS.map((format) => {
    const [mostSpecific] = rangesFor(format).flatMap(
      // The highest weight comes first, also for a repeated media range.
      (range) => accepted.find(({ type }) => type === range) ?? []
    );
    return mostSpecific?.q ?? 0;
  });
  const highest = Math.max(...weights);
  const best = SUPPORTED_FORMATS.filter((_, i) => weights[i] === highest);

  // For the same weight, the first media range in the header decides.
  const [selected] = accepted
    .filter(({ q }) => q > 0 && q === highest)
    .flatMap(({ type }) =>
      best.filter((format) => rangesFor(format).includes(type))
    );
  return selected ?? "application/problem+json";
}
