/**
 * @typedef {import("@idempot/core").IdempotencyRecord} IdempotencyRecord
 * @typedef {import("@idempot/core").IdempotencyStore} IdempotencyStore
 * @typedef {import("@idempot/core").LookupResult} LookupResult
 * @typedef {import("@idempot/core").StoredResponse} StoredResponse
 */

import { createRequire } from "node:module";
import { IdempotencyClaimLostError } from "@idempot/core";
import {
  MYSQL_LOCK_ERRORS,
  prepareMysqlTable,
  selectRecords,
  toClaimError
} from "@idempot/core/sql-store";
import { CONNECT_TIMEOUT_MS, StoreSetup } from "@idempot/core/store-setup";

const require = createRequire(import.meta.url);

const ER_LOCK_DEADLOCK = 1213;
const MAX_SAVE_ATTEMPTS = 3;

/**
 * Probe whether a user-supplied mysql2 pool was created with
 * multipleStatements enabled. mysql2 exposes its connection options at
 * pool.config.connectionConfig on the callback Pool and at
 * pool.pool.config.connectionConfig on the promise wrapper. Anything else
 * (other drivers, fakes, plain connections) is treated as not supporting
 * multiple statements and keeps the two-query lookup.
 *
 * @private
 * @param {any} pool
 * @returns {boolean}
 */
function poolSupportsMultipleStatements(pool) {
  const raw = pool?.pool ?? pool;
  return raw?.config?.connectionConfig?.multipleStatements === true;
}

/**
 * @typedef {Object} MysqlIdempotencyStoreOwnOptions
 * @property {string} [connectionString] - MySQL connection string
 * @property {string} [host] - MySQL host
 * @property {number} [port] - MySQL port
 * @property {string} [user] - MySQL user
 * @property {string} [password] - MySQL password
 * @property {string} [database] - MySQL database
 * @property {string} [tableName] - MySQL table name (default: "idempotency_records")
 * @property {import("mysql2/promise").PoolOptions} [connection] - Additional pool options.
 *   Top-level options take precedence.
 * @property {import("mysql2/promise").Pool} [pool] - A mysql2 pool to use instead of an own pool.
 *   It must have getConnection(), so a single connection does not work.
 */

/**
 * @typedef {MysqlIdempotencyStoreOwnOptions & import("mysql2/promise").PoolOptions} MysqlIdempotencyStoreOptions
 */

/**
 * @implements {IdempotencyStore}
 */
export class MysqlIdempotencyStore {
  /**
   * @type {import("mysql2/promise").Pool}
   */
  pool;

  /**
   * @type {string}
   */
  tableName;

  /**
   * Whether the pool supports multiple statements in one query. Only
   * guaranteed for pools created by this store.
   * @type {boolean}
   */
  multipleStatements;

  #setup = new StoreSetup(MYSQL_LOCK_ERRORS);

  /**
   * @param {MysqlIdempotencyStoreOptions} [options]
   */
  constructor(options = {}) {
    const {
      tableName = "idempotency_records",
      pool,
      connectionString,
      connection,
      ...poolOptions
    } = options;
    this.tableName = tableName;
    if (pool) {
      this.pool = pool;
      this.multipleStatements = poolSupportsMultipleStatements(pool);
    } else /* c8 ignore start */ {
      const mysql = require("mysql2/promise");
      const merged = {
        ...connection,
        // An unset top-level option must not hide the value in connection.
        ...Object.fromEntries(
          Object.entries({ uri: connectionString, ...poolOptions }).filter(
            ([, value]) => value !== undefined
          )
        )
      };
      // mysql2 prefers an option to the value in the connection string.
      if (
        !merged.uri ||
        !new URL(merged.uri).searchParams.has("connectTimeout")
      ) {
        merged.connectTimeout ??= CONNECT_TIMEOUT_MS;
      }
      this.pool = mysql.createPool({
        ...merged,
        // The store owns this pool and all its queries bind values as
        // placeholders, so batching the lookup into one round trip is safe.
        multipleStatements: true
      });
      this.multipleStatements = true;
      /* c8 ignore stop */
    } /* c8 ignore next */
  }

  /**
   * Close the database connection
   * @returns {Promise<void>}
   */
  async close() {
    // pool.end() never resolves if it runs before the stalled connection of a
    // setup is destroyed.
    this.#setup.close();
    await this.pool.end();
  }

  /**
   * Wait until the table exists.
   * @returns {Promise<void>}
   */
  #ready() {
    return this.#setup.ready(() => this.#runSetup());
  }

  /**
   * Run the setup on its own connection and always destroy that connection: a
   * stalled query keeps it busy, and the setup changes a session setting.
   * @returns {Promise<void>}
   */
  #runSetup() {
    return this.#setup.run(
      () => ({
        connect: () => this.pool.getConnection(),
        close(connection) {
          connection?.destroy();
          // destroy() waits for the server to close its side, and a frozen
          // server never does.
          /** @type {any} */ (connection)?.connection?.stream?.destroy();
        },
        closeLate: (connection) => connection.release()
      }),
      (connection, retryLocked) =>
        retryLocked(() =>
          prepareMysqlTable(async (sql) => (await connection.query(sql))[0], {
            tableName: this.tableName,
            isClosed: () => this.#setup.closed
          })
        )
    );
  }

  /**
   * Look up an idempotency record
   * @param {string} key
   * @param {string} fingerprint
   * @returns {Promise<LookupResult>}
   */
  async lookup(key, fingerprint) {
    await this.#ready();
    const now = Date.now();
    // Parallel lookups must not all purge the same records, so each one takes
    // 10 at random.
    const expiredSql = `SELECT \`key\` FROM (SELECT \`key\` FROM \`${this.tableName}\` WHERE expires_at <= ? LIMIT 100) AS expired ORDER BY RAND() LIMIT 10`;
    // One round trip instead of two: match on key OR fingerprint, then
    // disambiguate by value. `key` is the primary key so at most one row
    // can match it; the fingerprint index is not unique (transient
    // concurrent 'processing' rows can share a fingerprint), and any
    // matching row leads to the same replay or conflict decision. The
    // expiry guard sits inside each OR arm: the purge only reclaims up to
    // 10 rows, so expired records must never surface from this SELECT.
    const recordsSql = `SELECT * FROM \`${this.tableName}\` WHERE (\`key\` = ? AND expires_at > ?) OR (fingerprint = ? AND expires_at > ?)`;
    const recordsValues = [key, now, fingerprint, now];

    /** @type {any[]} */
    let expired;
    /** @type {any[]} */
    let rows;
    if (this.multipleStatements) {
      // Store-owned pool: both reads in a single round trip.
      const [results] = await this.pool.query(`${expiredSql}; ${recordsSql}`, [
        now,
        ...recordsValues
      ]);
      [expired, rows] = /** @type {any[][]} */ (results);
    } else {
      [expired] = /** @type {any} */ (await this.pool.query(expiredSql, [now]));
      [rows] = /** @type {any} */ (
        await this.pool.query(recordsSql, recordsValues)
      );
    }
    await this.#purge(
      expired.map((row) => row.key),
      now
    );

    return selectRecords(rows, key, fingerprint);
  }

  /**
   * Delete records by primary key. A delete by `expires_at` locks the index
   * entry before the row, and also the entry of the next record. It can then
   * deadlock with `complete`, which locks the row first.
   * @param {string[]} keys
   * @param {number} now - a record that expires later stays, because a request
   *   claimed or completed it after the read
   * @returns {Promise<void>}
   */
  async #purge(keys, now) {
    if (keys.length === 0) {
      return;
    }
    // Without "+ 0", MySQL can use the index on expires_at.
    await this.pool.query(
      `DELETE FROM \`${this.tableName}\` WHERE \`key\` IN (?) AND expires_at + 0 <= ?`,
      [keys, now]
    );
  }

  /**
   * Start processing a request
   * @param {string} key
   * @param {string} fingerprint
   * @param {number} ttlMs
   * @param {{lockTtlMs: number}} [lock] - time that the claim holds the key, in place of `ttlMs`
   * @returns {Promise<{expiresAt: number}>} the claim, to give to `complete`
   */
  async startProcessing(key, fingerprint, ttlMs, lock) {
    await this.#ready();
    const now = Date.now();
    // Each claim of a key has a later time than the claim before it, so the
    // time identifies the claim.
    const claim = { expiresAt: now + (lock?.lockTtlMs ?? ttlMs) };

    // Reclaim an expired row unconditionally, so a same-key retry after
    // expiry succeeds even when the purge batch has not reached the row
    // yet. The expiry predicate matches the lookup guard exactly, so every
    // row lookup hides is reclaimable.
    /** @type {any} */
    const reclaimed = await this.pool.query(
      `UPDATE \`${this.tableName}\` SET fingerprint = ?, status = 'processing', expires_at = ?, response_status = NULL, response_headers = NULL, response_body = NULL WHERE \`key\` = ? AND expires_at <= ?`,
      [fingerprint, claim.expiresAt, key, now]
    );
    if (reclaimed[0].affectedRows > 0) {
      return claim;
    }

    try {
      await this.pool.query(
        `INSERT INTO \`${this.tableName}\` (\`key\`, fingerprint, status, expires_at) VALUES (?, ?, 'processing', ?)`,
        [key, fingerprint, claim.expiresAt]
      );
    } catch (error) {
      throw toClaimError(error, key);
    }
    return claim;
  }

  /**
   * Mark a request as complete
   * @param {string} key
   * @param {StoredResponse} response
   * @param {{claim: any, ttlMs: number}} [claimed] - the claim, and the time to live of the response
   * @returns {Promise<void>}
   * @throws {IdempotencyClaimLostError} if the request no longer holds its claim
   */
  async complete(key, response, claimed) {
    await this.#ready();
    const expiresAt = claimed ? Date.now() + claimed.ttlMs : null;
    /** @type {any} */
    const result = await this.#save(
      `UPDATE \`${this.tableName}\` SET status = 'complete', response_status = ?, response_headers = ?, response_body = ?, expires_at = COALESCE(?, expires_at) WHERE \`key\` = ? AND expires_at = COALESCE(?, expires_at)`,
      [
        response.status,
        JSON.stringify(response.headers),
        response.body,
        expiresAt,
        key,
        claimed?.claim.expiresAt ?? null
      ]
    );

    if (result[0]?.affectedRows === 0) {
      throw claimed
        ? new IdempotencyClaimLostError(`Claim lost for key: ${key}`)
        : new Error(`No record found for key: ${key}`);
    }
  }

  /**
   * Run an update, and run it again after a deadlock. Other statements, such as
   * the purge of an earlier version of the store, can lock the index entry of a
   * record before its row, and the update locks them in the reverse order.
   * MySQL then undoes one of the two statements.
   * @param {string} sql
   * @param {any[]} values
   * @param {number} [attempts]
   * @returns {Promise<any>}
   */
  async #save(sql, values, attempts = MAX_SAVE_ATTEMPTS) {
    try {
      return await this.pool.query(sql, values);
    } catch (error) {
      const { errno } = /** @type {{errno?: number}} */ (error);
      if (errno !== ER_LOCK_DEADLOCK || attempts === 1) {
        throw error;
      }
      return this.#save(sql, values, attempts - 1);
    }
  }
}
