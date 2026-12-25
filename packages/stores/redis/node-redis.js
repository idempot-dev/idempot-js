/**
 * @typedef {import("@idempot/core").IdempotencyRecord} IdempotencyRecord
 * @typedef {import("@idempot/core").IdempotencyStore} IdempotencyStore
 * @typedef {import("@idempot/core").LookupResult} LookupResult
 * @typedef {import("@idempot/core").StoredResponse} StoredResponse
 */

/** @typedef {import("ioredis").Redis} Redis */

import { IdempotencyKeyExistsError } from "@idempot/core";

const DEFAULT_PREFIX = "idempotency:";

const CLAIM_AND_INDEX = `
  if not redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[3], 'NX') then
    return 'exists'
  end
  redis.call('SET', KEYS[2], ARGV[2], 'EX', ARGV[3])
  return 'claimed'
`;

/**
 * @typedef {Object} RedisIdempotencyStoreOptions
 * @property {Redis} client - The Redis client instance
 * @property {string} [prefix] - Key prefix (default: "idempotency:")
 */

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
   * @param {RedisIdempotencyStoreOptions} options
   */
  constructor(options) {
    if (!options?.client) {
      throw new Error(
        "RedisIdempotencyStore requires a `client` option: an ioredis instance"
      );
    }
    this.client = options.client;
    this.prefix = options.prefix ?? DEFAULT_PREFIX;
  }

  /**
   * @param {string} fingerprint
   * @returns {string}
   */
  #indexKey(fingerprint) {
    // The default prefix is not in the name, so that existing entries stay valid.
    const prefix = this.prefix === DEFAULT_PREFIX ? "" : this.prefix;
    return `fingerprint:${prefix}${fingerprint}`;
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
    pipeline.get(`${this.prefix}${key}`);
    pipeline.get(this.#indexKey(fingerprint));
    const results = await pipeline.exec();

    if (!results) {
      throw new Error("Redis returned no lookup results");
    }

    const [[keyError, byKeyJson], [fingerprintError, fpKeyJson]] =
      /** @type {[[Error | null, string | null], [Error | null, string | null]]} */ (
        results
      );

    // exec() does not reject when a command fails.
    const error = keyError ?? fingerprintError;
    if (error) {
      throw error;
    }

    // Parse record by key
    const byKey = byKeyJson ? JSON.parse(byKeyJson) : null;

    // If fingerprint found, fetch that record
    let byFingerprint = null;
    if (fpKeyJson) {
      const recordJson = await this.client.get(`${this.prefix}${fpKeyJson}`);
      const record = recordJson ? JSON.parse(recordJson) : null;
      if (record?.fingerprint === fingerprint) {
        byFingerprint = record;
      }
    }

    return { byKey, byFingerprint };
  }

  /**
   * Start processing a request
   * @param {string} key - The request key
   * @param {string} fingerprint - The request fingerprint
   * @param {number} ttlMs - Time to live in milliseconds
   * @returns {Promise<void>}
   */
  async startProcessing(key, fingerprint, ttlMs) {
    const record = {
      key,
      fingerprint,
      status: "processing",
      expiresAt: Date.now() + ttlMs
    };

    const ttlSeconds = Math.ceil(ttlMs / 1000);

    const result = await this.client.eval(
      CLAIM_AND_INDEX,
      2,
      `${this.prefix}${key}`,
      this.#indexKey(fingerprint),
      JSON.stringify(record),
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
  }

  /**
   * Mark a request as complete with its response
   * @param {string} key - The request key
   * @param {StoredResponse} response - The response object
   * @returns {Promise<void>}
   * @throws {Error} If no record found for key
   */
  async complete(key, response) {
    // Fetch existing record
    const existingJson = await this.client.get(`${this.prefix}${key}`);
    if (!existingJson) {
      throw new Error(`No record found for key: ${key}`);
    }

    const record = JSON.parse(existingJson);
    record.status = "complete";
    record.response = response;

    // Get remaining TTL and re-set with updated record
    const ttl = await this.client.ttl(`${this.prefix}${key}`);
    if (ttl > 0) {
      await this.client.setex(
        `${this.prefix}${key}`,
        ttl,
        JSON.stringify(record)
      );
    } else {
      throw new Error(`Record expired or missing for key: ${key}`);
    }
  }
}
