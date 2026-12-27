import { randomUUID } from "node:crypto";
import { applyDefaults } from "./apply-defaults.js";
import {
  MARKDOWN_FORMAT,
  selectResponseFormat
} from "./content-negotiation.js";
import { DEFAULT_OPTIONS } from "./default-options.js";
import { IdempotencyKeyExistsError } from "./errors.js";
import { FailureLog } from "./failure-log.js";
import { generateFingerprint } from "./fingerprint.js";
import { formatAsMarkdown } from "./markdown-formatter.js";
import {
  conflictErrorResponse,
  keyValidationErrorResponse,
  missingKeyResponse,
  nestedTooDeeplyResponse,
  scopeUnavailableResponse,
  storeUnavailableResponse
} from "./problem-json.js";
import { findOwner, identifyRequest } from "./request-identity.js";
import { withResilience } from "./resilience.js";
import {
  prepareCachedResponse,
  prepareStoredResponse
} from "./stored-response.js";
import { toLoggable } from "./to-loggable.js";
import {
  checkLookupConflicts,
  getCachedResponse,
  IDEMPOTENCY_KEY_PROCESSING_MESSAGE,
  reconcileLookup,
  shouldProcessRequest,
  validateIdempotencyKey,
  validateIdempotencyOptions
} from "./validation.js";

export { captureWebResponse } from "./capture-web-response.js";
export { createParsedBodyReader } from "./parsed-body.js";

/**
 * @typedef {import("./store/interface.js").IdempotencyRecord} IdempotencyRecord
 * @typedef {import("./store/interface.js").LookupResult} LookupResult
 * @typedef {import("./default-options.js").IdempotencyOptions} IdempotencyOptions
 * @typedef {import("./resilience.js").IdempotencyCircuit} IdempotencyCircuit
 * @typedef {import("./problem-json.js").ProblemDetails} ProblemDetails
 * @typedef {import("./default-options.js").ErrorFormatter} ErrorFormatter
 * @typedef {import("./stored-response.js").CachedResponse} CachedResponse
 * @typedef {import("./stored-response.js").SentResponse} SentResponse
 */

/**
 * How the flow reads a request.
 * @typedef {Object} FlowRequest
 * @property {string} method - In upper case
 * @property {string} [url] - The URL that the server received, before a rewrite
 *   and with the prefix of a router. Without it, a key has one record for all
 *   paths and methods, and a request is refused if the application sets
 *   `scope`.
 * @property {unknown} [source] - The request of the framework, for `scope`.
 *   Without it, a request is refused if the application sets `scope`
 * @property {(name: string) => string | undefined} getHeader - Gets the value
 *   of a header. The name is in lower case.
 * @property {() => string | ArrayBuffer | Promise<string | ArrayBuffer>} readBody -
 *   Gets the body as text or as bytes. Give the bytes if they are available: a
 *   conversion to text can lose data. The flow calls it at most one time, and
 *   only for a request with a valid key.
 */

/**
 * Call the handler without idempotency.
 * @typedef {{kind: "pass"}} PassOutcome
 */

/**
 * Send this problem response, and do not call the handler. The body is an object
 * for the JSON formats, so that the framework can serialize it with the settings
 * of the application. It is a string for Markdown. With an `errorFormatter`, it
 * is the result of that function, and a string is already JSON.
 * @typedef {{kind: "problem", status: number, headers: Record<string, string>, body: unknown}} ProblemOutcome
 */

/**
 * Send this stored response, and do not call the handler. It is ready to send:
 * do not give it to `prepareCachedResponse`.
 * @typedef {{kind: "replay", response: CachedResponse}} ReplayOutcome
 */

/**
 * Call the handler, then give its response to `complete`. The promise from
 * `complete` never rejects: a response that cannot be saved is logged. If the
 * adapter can wait for it before it sends the response, it must. If not, a client
 * that retries immediately can get a conflict in place of the replay.
 * @typedef {{kind: "run", complete: (response: SentResponse) => Promise<void>}} RunOutcome
 */

/** @typedef {PassOutcome | ProblemOutcome | ReplayOutcome | RunOutcome} FlowOutcome */

/**
 * Makes the body of a problem response with the function of the application.
 * An error in that function must not reach the adapter: Express 4 does not
 * handle it, and the process stops.
 * @param {ProblemDetails} problem
 * @param {ErrorFormatter} errorFormatter
 * @returns {unknown} `undefined` if the function failed
 */
function formatProblem(problem, errorFormatter) {
  try {
    // With a copy, the function cannot change the status of the response.
    const body = /** @type {any} */ (errorFormatter({ ...problem }));
    if (typeof body?.then === "function") {
      Promise.resolve(body).catch(() => {});
      throw new TypeError("errorFormatter must not be async");
    }
    if (Object.prototype.toString.call(body) === "[object Response]") {
      throw new TypeError(
        "errorFormatter must return the body, not a Response"
      );
    }
    const json = JSON.stringify(body);
    if (json === undefined) {
      throw new TypeError(
        "errorFormatter must return a value that JSON can contain"
      );
    }
    // Fastify gives some objects a special meaning, so return plain data. The
    // adapters send a string as it is, so it must be JSON here.
    const data = JSON.parse(json);
    return typeof data === "string" ? json : data;
  } catch (error) {
    console.error("The errorFormatter failed:", toLoggable(error));
  }
}

/**
 * @param {ProblemDetails} problem
 * @param {Object} options
 * @param {string} options.acceptHeader
 * @param {ErrorFormatter} [options.errorFormatter] - Makes the body for the JSON formats
 * @param {Record<string, string>} [options.headers] - Headers to send with the content type
 * @returns {ProblemOutcome}
 */
function createProblemOutcome(
  problem,
  { acceptHeader, errorFormatter, headers }
) {
  const format = selectResponseFormat(acceptHeader);
  if (errorFormatter && format !== MARKDOWN_FORMAT) {
    const body = formatProblem(problem, errorFormatter);
    if (body !== undefined) {
      return {
        kind: "problem",
        status: problem.status,
        headers: {
          ...headers,
          "Content-Type": "application/json; charset=utf-8"
        },
        body
      };
    }
  }
  return {
    kind: "problem",
    status: problem.status,
    headers: { ...headers, "Content-Type": `${format}; charset=utf-8` },
    body: format === MARKDOWN_FORMAT ? formatAsMarkdown(problem) : problem
  };
}

/**
 * True for the error that Node and Bun throw if the recursion is too deep. Other
 * errors are also a `RangeError`, for example for an invalid date.
 * @param {unknown} error
 * @returns {boolean}
 */
function isStackOverflow(error) {
  return (
    error instanceof RangeError &&
    error.message.startsWith("Maximum call stack size exceeded")
  );
}

/**
 * Makes the request flow for the framework adapters. For each request, an
 * adapter calls `begin` before the handler and does what the outcome tells it.
 *
 * `begin` gives a promise only if it needs the body. For all other requests, it
 * gives the outcome itself. In Express, use `await` only if the result is a
 * promise. An unnecessary wait lets the body flow to a listener that earlier
 * middleware added, and a later body parser then fails or finds no body. The
 * other adapters can always use `await`.
 *
 * If `readBody` throws or rejects, the promise rejects with the same error. The
 * exception is a stack overflow: its cause is a body with too many nested
 * levels, so the outcome is a problem.
 *
 * This module is internal: only the adapters of idempot-js use it, and it can
 * change in each release.
 * @param {IdempotencyOptions} options
 * @returns {{begin: (request: FlowRequest) => FlowOutcome | Promise<FlowOutcome>, circuit: IdempotencyCircuit}}
 * @throws {Error} if there is no store or an option is invalid
 */
export function createRequestFlow(options) {
  const opts = applyDefaults(DEFAULT_OPTIONS, options);
  if (!opts.store) {
    throw new Error(
      "IdempotencyStore must be provided. " +
        "Use SqliteIdempotencyStore({ path: ':memory:' }) for development"
    );
  }
  validateIdempotencyOptions(opts);
  const { required, ttlMs, excludeFields, minKeyLength, maxKeyLength } = opts;
  const { errorFormatter, retryAfterMs } = opts;
  // The default lock time can be above a short `ttlMs`.
  const lockTtlMs = Math.min(opts.lockTtlMs, ttlMs);
  /** @type {Record<string, string>} */
  const retryHeaders = retryAfterMs
    ? { "Retry-After": String(Math.ceil(retryAfterMs / 1000)) }
    : {};
  const { store, circuit } = withResilience(opts.store, opts.resilience);
  const scopeFailures = new FailureLog(
    "Failed to find the scope of a request:"
  );

  /**
   * @param {FlowRequest} request
   * @returns {FlowOutcome | Promise<FlowOutcome>}
   */
  const begin = ({ method, url, source, getHeader, readBody }) => {
    if (!shouldProcessRequest(method)) {
      return { kind: "pass" };
    }

    const key = getHeader("idempotency-key");
    if (key === undefined && !required) {
      return { kind: "pass" };
    }

    const instance = `urn:uuid:${randomUUID()}`;
    /**
     * @param {ProblemDetails} problem
     * @param {Record<string, string>} [headers]
     * @returns {ProblemOutcome}
     */
    const refuse = (problem, headers) =>
      createProblemOutcome(problem, {
        acceptHeader: getHeader("accept") ?? "",
        errorFormatter,
        headers
      });

    if (key === undefined) {
      return refuse(missingKeyResponse({ status: 400, instance }));
    }

    const keyValidation = validateIdempotencyKey(key, {
      minKeyLength,
      maxKeyLength
    });
    if (!keyValidation.valid) {
      return refuse(
        keyValidationErrorResponse(keyValidation.error, {
          status: 400,
          instance,
          idempotencyKey: key
        })
      );
    }

    /** @type {string | undefined} */
    let owner;
    if (opts.scope) {
      try {
        if (url === undefined || source === undefined) {
          throw new Error("This adapter does not support the option scope");
        }
        owner = findOwner(opts.scope, source);
        scopeFailures.reset();
      } catch (error) {
        // Without a refusal, two owners can share a record.
        scopeFailures.report(error);
        return refuse(scopeUnavailableResponse({ status: 503, instance }));
      }
    }

    return claimKey({ method, url, owner, key, instance, readBody, refuse });
  };

  /**
   * Claims a valid key, or finds why the handler must not run.
   * @param {{method: string, url?: string, owner?: string, key: string, instance: string, readBody: FlowRequest["readBody"], refuse: (problem: ProblemDetails, headers?: Record<string, string>) => ProblemOutcome}} request
   * @returns {Promise<FlowOutcome>}
   */
  const claimKey = async ({
    method,
    url,
    owner,
    key,
    instance,
    readBody,
    refuse
  }) => {
    let bodyFingerprint;
    try {
      bodyFingerprint = await generateFingerprint(
        await readBody(),
        excludeFields
      );
    } catch (error) {
      if (!isStackOverflow(error)) {
        throw error;
      }
      return refuse(
        nestedTooDeeplyResponse({ status: 400, instance, idempotencyKey: key })
      );
    }

    // Problems and logs have `key`. The store has `recordKey`.
    const { recordKey, fingerprint } =
      url === undefined
        ? { recordKey: key, fingerprint: bodyFingerprint }
        : identifyRequest({
            method,
            url,
            owner,
            key,
            bodyFingerprint
          });

    const refuseUnavailable = () =>
      refuse(storeUnavailableResponse({ status: 503, instance }));
    /**
     * @param {number} status
     * @param {string} error
     * @returns {ProblemOutcome}
     */
    const refuseConflict = (status, error) => {
      const problem = conflictErrorResponse(status, error, {
        instance,
        idempotencyKey: key
      });
      return refuse(problem, problem.retryable ? retryHeaders : undefined);
    };

    /**
     * @param {IdempotencyRecord} record
     * @returns {ProblemOutcome}
     */
    const refuseDamaged = (record) => {
      console.warn("The idempotency record cannot be replayed:", {
        key,
        status: record.status,
        instance
      });
      return refuseConflict(409, IDEMPOTENCY_KEY_PROCESSING_MESSAGE);
    };

    /**
     * Applies the rules for the records that a lookup with these values found.
     * @param {LookupResult} lookup
     * @param {string} storedKey
     * @param {string} storedFingerprint
     * @returns {ProblemOutcome | ReplayOutcome | undefined}
     */
    const decideOutcome = (lookup, storedKey, storedFingerprint) => {
      const conflict = checkLookupConflicts(
        lookup,
        storedKey,
        storedFingerprint
      );
      if (conflict.conflict) {
        return refuseConflict(conflict.status, conflict.error);
      }
      const cached = getCachedResponse(lookup);
      if (cached) {
        return { kind: "replay", response: prepareCachedResponse(cached) };
      }
    };

    /**
     * Finds the outcome that the store already has for this request. Without an
     * outcome, `record` is a record that cannot be replayed, if there is one.
     *
     * Earlier versions saved a record with the key of the client and the
     * fingerprint of the body. Such a record applies if the request has no
     * record of its own, because the handler possibly ran before the upgrade.
     * @returns {Promise<{outcome?: ProblemOutcome | ReplayOutcome, record?: IdempotencyRecord | null}>}
     */
    const findOutcome = async () => {
      let lookup;
      /** @type {IdempotencyRecord | null} */
      let earlier = null;
      try {
        lookup = reconcileLookup(
          await store.lookup(recordKey, fingerprint),
          recordKey
        );
        if (!lookup.byKey && url !== undefined) {
          earlier = reconcileLookup(
            await store.lookup(key, bodyFingerprint),
            key
          ).byKey;
        }
      } catch {
        return { outcome: refuseUnavailable() };
      }
      if (earlier) {
        // A record with a different key does not apply: it has no path, so its
        // request can be a different operation.
        const lookupByKey = { byKey: earlier, byFingerprint: null };
        return {
          outcome:
            decideOutcome(lookupByKey, key, bodyFingerprint) ??
            refuseDamaged(earlier)
        };
      }
      return {
        outcome: decideOutcome(lookup, recordKey, fingerprint),
        record: lookup.byKey
      };
    };

    const { outcome } = await findOutcome();
    if (outcome) {
      return outcome;
    }

    /** @type {unknown} */
    let claim;
    try {
      claim = await store.startProcessing(recordKey, fingerprint, ttlMs, {
        lockTtlMs
      });
    } catch (error) {
      if (!(error instanceof IdempotencyKeyExistsError)) {
        return refuseUnavailable();
      }

      const winner = await findOutcome();
      if (winner.outcome) {
        return winner.outcome;
      }
      // The record of the winner expired, or it is damaged. The handler possibly
      // ran, so the client must retry.
      if (winner.record) {
        return refuseDamaged(winner.record);
      }
      return refuseConflict(409, IDEMPOTENCY_KEY_PROCESSING_MESSAGE);
    }

    return {
      kind: "run",
      complete: async (response) => {
        try {
          const stored = prepareStoredResponse(response);
          // Without a claim, the store does not support `lockTtlMs`.
          await (claim === undefined
            ? store.complete(recordKey, stored)
            : store.complete(recordKey, stored, { claim, ttlMs }));
        } catch (error) {
          console.error("Failed to cache response:", toLoggable(error), {
            key,
            instance
          });
        }
      }
    };
  };

  return { begin, circuit };
}
