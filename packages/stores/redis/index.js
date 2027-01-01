/**
 * @typedef {import("@idempot/core").IdempotencyRecord} IdempotencyRecord
 * @typedef {import("@idempot/core").IdempotencyStore} IdempotencyStore
 * @typedef {import("@idempot/core").LookupResult} LookupResult
 * @typedef {import("@idempot/core").StoredResponse} StoredResponse
 */

/** @typedef {import("ioredis").Redis} Redis */

import {
  IdempotencyClaimLostError,
  IdempotencyKeyExistsError
} from "@idempot/core";
import { CLAIM_AND_INDEX, COMPLETE_AND_INDEX } from "./scripts.js";

const DEFAULT_PREFIX = "idempotency:";
const INDEX_PREFIX = "fingerprint:";

/**
 * @typedef {Object} RedisIdempotencyStoreOptions
 * @property {Redis} client - The Redis client instance
 * @property {string} [prefix] - Key prefix (default: "idempotency:"). It must not
 *   be empty or start with "fingerprint:", which the store uses for its index
 */

/**
 * A claim of a key. It is opaque to callers: give it to `complete`, and do not
 * read it.
 * @typedef {{expiresAt: number, fingerprint: string}} RedisClaim
 */

/**
 * The record of a claim. Its JSON text must always be the same for a claim,
 * because the store compares it with the record in Redis.
 * @param {string} key
 * @param {RedisClaim} claim
 * @returns {IdempotencyRecord}
 */
function toProcessingRecord(key, { expiresAt, fingerprint }) {
  return { key, fingerprint, status: "processing", expiresAt };
}

/**
 * @implements {IdempotencyStore}
 */
export class RedisIdempotencyStore {
  /**
   * Close the Redis connection
   * @returns {Promise<void>}
   */
  async close() {
    await this.client.quit();
  }
  /**
   * @type {Redis}
   */
  client;

  /**
   * @type {string}
   */
  prefix;

  /**
   * Create a store that uses the given client. `close` also closes the client.
   * @param {RedisIdempotencyStoreOptions} options
   * @throws {Error} If `client` is missing, or if `prefix` is not permitted
   */
  constructor(options) {
    if (!options?.client) {
      throw new Error(
        "RedisIdempotencyStore requires a `client` option: an ioredis instance"
      );
    }
    this.client = options.client;
    const prefix = options.prefix ?? DEFAULT_PREFIX;
    if (prefix === "" || prefix.startsWith(INDEX_PREFIX)) {
      throw new Error(
        `RedisIdempotencyStore requires a \`prefix\` that is not empty and does not start with "${INDEX_PREFIX}"`
      );
    }
    this.prefix = prefix;
  }

  /**
   * @param {string} key
   * @returns {string}
   */
  #recordKey(key) {
    return `${this.prefix}${key}`;
  }

  /**
   * @param {string} fingerprint
   * @returns {string}
   */
  #indexKey(fingerprint) {
    // The default prefix is not in the name, so that existing entries stay valid.
    const prefix = this.prefix === DEFAULT_PREFIX ? "" : this.prefix;
    return `${INDEX_PREFIX}${prefix}${fingerprint}`;
  }

  /**
   * Look up an idempotency record by key and fingerprint
   * @param {string} key - The request key
   * @param {string} fingerprint - The request fingerprint
   * @returns {Promise<LookupResult>}
   */
  async lookup(key, fingerprint) {
    // Pipeline for parallel execution
    const pipeline = this.client.pipeline();
    pipeline.get(this.#recordKey(key));
    pipeline.get(this.#indexKey(fingerprint));
    const results = await pipeline.exec();

    if (!results) {
      throw new Error("Redis returned no lookup results");
    }

    const [[keyError, byKeyJson], [fingerprintError, indexedKey]] =
      /** @type {[[Error | null, string | null], [Error | null, string | null]]} */ (
        results
      );

    // exec() does not reject when a command fails.
    const error = keyError ?? fingerprintError;
    if (error) {
      throw error;
    }

    const byKey = byKeyJson ? JSON.parse(byKeyJson) : null;

    // If the read by key found nothing, a claim can start before this read.
    let indexed = indexedKey === key ? byKey : null;
    if (indexedKey !== null && !indexed) {
      const indexedJson = await this.client.get(this.#recordKey(indexedKey));
      indexed = indexedJson ? JSON.parse(indexedJson) : null;
    }
    // An index entry can point to a later record with a different fingerprint.
    const byFingerprint = indexed?.fingerprint === fingerprint ? indexed : null;

    return { byKey, byFingerprint };
  }

  /**
   * Start processing a request
   * @param {string} key - The request key
   * @param {string} fingerprint - The request fingerprint
   * @param {number} ttlMs - Time to live in milliseconds
   * @param {{lockTtlMs: number}} [lock] - Time that the claim holds the key, in place of `ttlMs`
   * @returns {Promise<RedisClaim>}
   */
  async startProcessing(key, fingerprint, ttlMs, lock) {
    const holdMs = lock?.lockTtlMs ?? ttlMs;
    // Each claim of a key has a later time than the claim before it, so the
    // time identifies the claim.
    const claim = { expiresAt: Date.now() + holdMs, fingerprint };

    const ttlSeconds = Math.ceil(holdMs / 1000);

    const result = await this.client.eval(
      CLAIM_AND_INDEX,
      2,
      this.#recordKey(key),
      this.#indexKey(fingerprint),
      JSON.stringify(toProcessingRecord(key, claim)),
      key,
      ttlSeconds
    );

    if (result === "exists") {
      throw new IdempotencyKeyExistsError(
        `Idempotency key already exists: ${key}`
      );
    }
    if (result !== "claimed") {
      throw new Error("Unexpected Redis claim reply");
    }
    return claim;
  }

  /**
   * Mark a request as complete with its response
   * @param {string} key - The request key
   * @param {StoredResponse} response - The response object
   * @param {{claim: any, ttlMs: number}} [claimed] - The claim, and the time to live of the response.
   *   The claim is a `RedisClaim`, but with that type the store does not match `IdempotencyStore` in strict TypeScript
   * @returns {Promise<void>}
   * @throws {IdempotencyClaimLostError} If the request no longer holds its claim,
   *   or if no claim is given and the record changes during the call
   * @throws {Error} If no claim is given and no record found for key
   */
  async complete(key, response, claimed) {
    if (claimed) {
      const { claim, ttlMs } = claimed;
      const current = toProcessingRecord(key, claim);
      const expiresAt = Date.now() + ttlMs;
      return this.#replaceRecord(
        JSON.stringify(current),
        { ...current, status: "complete", expiresAt, response },
        ttlMs
      );
    }

    const currentJson = await this.client.get(this.#recordKey(key));
    if (!currentJson) {
      throw new Error(`No record found for key: ${key}`);
    }
    const current = JSON.parse(currentJson);
    // Redis rounds up, so it can still have a record that expired.
    const ttlMs = Math.max(current.expiresAt - Date.now(), 1);
    return this.#replaceRecord(
      currentJson,
      { ...current, status: "complete", response },
      ttlMs
    );
  }

  /**
   * Replace a record and renew its fingerprint entry
   * @param {string} currentJson - The record that Redis must still have
   * @param {IdempotencyRecord} record - The new record, with the same key and fingerprint
   * @param {number} ttlMs - Time to live in milliseconds
   * @returns {Promise<void>}
   * @throws {IdempotencyClaimLostError} If Redis has a different record, or none
   */
  async #replaceRecord(currentJson, record, ttlMs) {
    const { key, fingerprint } = record;
    const result = await this.client.eval(
      COMPLETE_AND_INDEX,
      2,
      this.#recordKey(key),
      this.#indexKey(fingerprint),
      JSON.stringify(record),
      key,
      Math.ceil(ttlMs / 1000),
      currentJson
    );

    if (result === "lost") {
      throw new IdempotencyClaimLostError(`Claim lost for key: ${key}`);
    }
    if (result !== "saved") {
      throw new Error("Unexpected Redis completion reply");
    }
  }
}
