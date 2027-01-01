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

const DEFAULT_PREFIX = "idempotency:";
const INDEX_PREFIX = "fingerprint:";

const CLAIM_AND_INDEX = `
  if not redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[3], 'NX') then
    return 'exists'
  end
  redis.call('SET', KEYS[2], ARGV[2], 'EX', ARGV[3])
  return 'claimed'
`;

// A client can send the script again after a lost reply. The second run finds
// the expiry time of the first run and does not write.
const COMPLETE_AND_INDEX = `
  local current = redis.call('GET', KEYS[1])
  if not current then
    return 'lost'
  end
  local record = cjson.decode(current)
  if record.expiresAt ~= tonumber(ARGV[1]) then
    if record.status == 'complete' and record.expiresAt == tonumber(ARGV[2]) then
      return 'saved'
    end
    return 'lost'
  end
  redis.call('SET', KEYS[1], ARGV[3], 'EX', ARGV[5])
  local indexed = redis.call('GET', KEYS[2])
  if not indexed or indexed == ARGV[4] then
    redis.call('SET', KEYS[2], ARGV[4], 'EX', ARGV[5])
  end
  return 'saved'
`;

/**
 * @typedef {Object} RedisIdempotencyStoreOptions
 * @property {Redis} client - The Redis client instance
 * @property {string} [prefix] - Key prefix (default: "idempotency:"). It must not
 *   be empty or start with "fingerprint:", which the store uses for its index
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

    // Parse record by key
    const byKey = byKeyJson ? JSON.parse(byKeyJson) : null;

    // If fingerprint found, fetch that record
    let byFingerprint = null;
    if (indexedKey) {
      const recordJson = await this.client.get(this.#recordKey(indexedKey));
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
   * @param {{lockTtlMs: number}} [lock] - Time that the claim holds the key, in place of `ttlMs`
   * @returns {Promise<{expiresAt: number, fingerprint: string}>} The claim, to give to `complete`
   */
  async startProcessing(key, fingerprint, ttlMs, lock) {
    const holdMs = lock?.lockTtlMs ?? ttlMs;
    // Each claim of a key has a later time than the claim before it, so the
    // time identifies the claim.
    const expiresAt = Date.now() + holdMs;
    const record = { key, fingerprint, status: "processing", expiresAt };

    const ttlSeconds = Math.ceil(holdMs / 1000);

    const result = await this.client.eval(
      CLAIM_AND_INDEX,
      2,
      this.#recordKey(key),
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
    return { expiresAt, fingerprint };
  }

  /**
   * Mark a request as complete with its response
   * @param {string} key - The request key
   * @param {StoredResponse} response - The response object
   * @param {{claim: any, ttlMs: number}} [claimed] - The claim, and the time to live of the response
   * @returns {Promise<void>}
   * @throws {IdempotencyClaimLostError} If the request no longer holds its claim
   * @throws {Error} If no claim is given and no record found for key
   */
  async complete(key, response, claimed) {
    if (claimed) {
      return this.#completeClaim(key, response, claimed);
    }

    // Fetch existing record
    const recordKey = this.#recordKey(key);
    const existingJson = await this.client.get(recordKey);
    if (!existingJson) {
      throw new Error(`No record found for key: ${key}`);
    }

    const record = JSON.parse(existingJson);
    record.status = "complete";
    record.response = response;

    // Get remaining TTL and re-set with updated record
    const ttl = await this.client.ttl(recordKey);
    if (ttl > 0) {
      await this.client.setex(recordKey, ttl, JSON.stringify(record));
    } else {
      throw new Error(`Record expired or missing for key: ${key}`);
    }
  }

  /**
   * @param {string} key
   * @param {StoredResponse} response
   * @param {{claim: any, ttlMs: number}} claimed
   * @returns {Promise<void>}
   */
  async #completeClaim(key, response, { claim, ttlMs }) {
    const { fingerprint } = claim;
    const expiresAt = Date.now() + ttlMs;
    const record = {
      key,
      fingerprint,
      status: "complete",
      expiresAt,
      response
    };

    const result = await this.client.eval(
      COMPLETE_AND_INDEX,
      2,
      this.#recordKey(key),
      this.#indexKey(fingerprint),
      claim.expiresAt,
      expiresAt,
      JSON.stringify(record),
      key,
      Math.ceil(ttlMs / 1000)
    );

    if (result === "lost") {
      throw new IdempotencyClaimLostError(`Claim lost for key: ${key}`);
    }
    if (result !== "saved") {
      throw new Error("Unexpected Redis completion reply");
    }
  }
}
