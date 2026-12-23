/**
 * @typedef {import("@idempot/core").IdempotencyRecord} IdempotencyRecord
 * @typedef {import("@idempot/core").IdempotencyStore} IdempotencyStore
 */

import { createRequire } from "module";
import { IdempotencyKeyExistsError } from "@idempot/core";
import { PreparedStatementPool } from "./prepared-statement-pool.js";

const require = createRequire(import.meta.url);

const SETUP_TIMEOUT_MS = 5000;
// Less than SETUP_TIMEOUT_MS, so that the server stops before the client.
const SETUP_LOCK_TIMEOUT_MS = 4000;
// CREATE ... IF NOT EXISTS fails with one of these if another instance creates
// the same object at the same time: unique_violation, duplicate_object,
// duplicate_schema, duplicate_table.
const CREATE_RACE_CODES = ["23505", "42710", "42P06", "42P07"];

/**
 * @typedef {Object} PostgresIdempotencyStoreOwnOptions
 * @property {string} [connectionString] - PostgreSQL connection string
 * @property {import("pg").PoolConfig} [connection] - Connection pool options (passed to pg.Pool).
 *   Top-level options take precedence.
 * @property {string} [schema="public"] - Database schema for the idempotency table
 * @property {number} [preparedPoolSize=2] - Dedicated prepared-statement clients for lookups
 *   (store-owned pools only; 0 falls back to pool.query). User-provided pools always use
 *   pool.query.
 * @property {import("pg").Pool} [pool] - Optional pre-configured pool (for testing)
 */

/**
 * The options of pg.Pool, except connectionString. This is a copy of PoolConfig
 * from @types/pg 8.23.1: an import becomes "any" without @types/pg, and "any"
 * disables the type check of all store options.
 *
 * @typedef {Object} PostgresPoolOptions
 * @property {string} [host]
 * @property {number} [port]
 * @property {string} [user]
 * @property {string | (() => string | Promise<string>)} [password]
 * @property {string} [database]
 * @property {boolean | object} [ssl]
 * @property {"postgres" | "direct"} [sslnegotiation]
 * @property {boolean} [enableChannelBinding]
 * @property {string} [application_name]
 * @property {string} [fallback_application_name]
 * @property {string} [client_encoding]
 * @property {string} [options]
 * @property {false | number} [statement_timeout]
 * @property {number} [query_timeout]
 * @property {number} [lock_timeout]
 * @property {number} [idle_in_transaction_session_timeout]
 * @property {number} [connectionTimeoutMillis]
 * @property {boolean} [keepAlive]
 * @property {number} [keepAliveInitialDelayMillis]
 * @property {boolean} [pipeline]
 * @property {object} [types]
 * @property {Function} [stream]
 * @property {number} [max]
 * @property {number} [min]
 * @property {number | null} [idleTimeoutMillis]
 * @property {number} [maxUses]
 * @property {number} [maxLifetimeSeconds]
 * @property {boolean} [allowExitOnIdle]
 * @property {Function} [log]
 * @property {Function} [onConnect]
 * @property {Function} [verify]
 * @property {Function} [Client]
 * @property {Function} [Promise]
 */

/**
 * @typedef {PostgresIdempotencyStoreOwnOptions & PostgresPoolOptions} PostgresIdempotencyStoreOptions
 */

/**
 * @implements {IdempotencyStore}
 */

export class PostgresIdempotencyStore {
  /**
   * @type {import("pg").Pool}
   */
  pool;

  /**
   * @type {string}
   */
  schema;

  /**
   * Dedicated prepared-statement clients for the lookup (null when the
   * store does not own its pool). An owned pool always holds a
   * PreparedLookupPool; preparedPoolSize 0 makes it empty, so every lookup
   * falls back to the regular pool.
   * @type {PreparedStatementPool | null}
   */
  preparedPool;

  /**
   * The lookup statement: a data-modifying CTE that purges up to 10
   * expired rows before the guarded OR-SELECT. Built once: also the
   * statement text prepared on the dedicated lookup clients.
   * @type {string}
   */
  lookupSQL;

  /**
   * The schema setup in progress or done; null after a failed setup.
   * @type {Promise<void> | null}
   */
  #schemaReady = null;

  /**
   * Releases the operations that wait for the newest setup.
   * @type {() => void}
   */
  #resolveReady;

  /**
   * @param {PostgresIdempotencyStoreOptions} [options]
   */
  constructor(options = {}) {
    this.schema = options.schema ?? "public";
    this.quotedSchemaIdentifier = `"${this.schema.replace(/"/g, '""')}"`;
    this.lookupSQL = `WITH cleanup AS (
         DELETE FROM ${this.quotedSchemaIdentifier}.idempotency_records
         WHERE key IN (
           SELECT key FROM ${this.quotedSchemaIdentifier}.idempotency_records
           WHERE expires_at <= $1
           ORDER BY expires_at
           LIMIT 10
         )
       )
       SELECT * FROM ${this.quotedSchemaIdentifier}.idempotency_records
       WHERE (key = $2 AND expires_at > $1)
          OR (fingerprint = $3 AND expires_at > $1)`;
    if (options.pool) {
      this.pool = options.pool;
      this.preparedPool = null;
    } else {
      const { Pool, Client } = require("pg");
      // pg uses the key "connection" for its internal connection object, so
      // the option must not reach pg under that name.
      const { connection, ...topLevelOptions } = options;
      const poolOptions = {
        ...connection,
        // An unset top-level option must not hide the value in connection.
        ...Object.fromEntries(
          Object.entries(topLevelOptions).filter(
            ([, value]) => value !== undefined
          )
        )
      };
      // Also for the dedicated clients: close() waits for their connection.
      poolOptions.connectionTimeoutMillis ??= SETUP_TIMEOUT_MS;
      this.pool = new Pool(poolOptions);
      // Without a listener, an idle client that loses its connection ends the
      // process. The pool already removed that client.
      this.pool.on("error", () => {});
      // Named prepared statements are per server session, so the store's
      // statements run on dedicated clients instead of the rotating pool.
      // A preparedPoolSize of 0 creates an empty pool: every statement
      // then falls back to the regular pool.
      this.preparedPool = new PreparedStatementPool({
        clientFactory: () => new Client(poolOptions),
        size: options.preparedPoolSize ?? 2
      });
    }
    // The middlewares answer 503 without a log, so report the cause here.
    this.#ensureSchema().catch((error) => {
      console.error("Failed to set up the idempotency schema:", error);
    });
  }

  /**
   * Wait for the schema setup, at most SETUP_TIMEOUT_MS. A setup that failed,
   * or that is not done in that time, runs again on the next call.
   * @returns {Promise<void>}
   */
  #ensureSchema() {
    if (!this.#schemaReady) {
      const setup = this.initSchema();
      const ready = new Promise((resolve, reject) => {
        this.#resolveReady = resolve;
        const fail = (error) => {
          clearTimeout(timer);
          if (this.#schemaReady === ready) this.#schemaReady = null;
          reject(error);
        };
        // A lost connection can leave a query without a reply. Do not let that
        // block the operations.
        const timer = setTimeout(
          fail,
          SETUP_TIMEOUT_MS,
          new Error(`The schema setup did not finish in ${SETUP_TIMEOUT_MS} ms`)
        );
        timer.unref();
        setup.then(() => {
          clearTimeout(timer);
          // A setup that finishes after the timeout is also valid, also for
          // the operations that wait for a newer one.
          this.#schemaReady = setup;
          this.#resolveReady();
        }, fail);
      });
      this.#schemaReady = ready;
    }
    return this.#schemaReady;
  }

  /**
   * Initialize the database schema
   * @returns {Promise<void>}
   */
  async initSchema() {
    const createTableSQL = `
      CREATE TABLE IF NOT EXISTS ${this.quotedSchemaIdentifier}.idempotency_records (
        key TEXT PRIMARY KEY,
        fingerprint TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('processing', 'complete')),
        response_status INTEGER,
        response_headers TEXT,
        response_body TEXT,
        expires_at BIGINT NOT NULL
      )
    `;
    const statements = {
      schema: `CREATE SCHEMA IF NOT EXISTS ${this.quotedSchemaIdentifier}`,
      idempotency_records: createTableSQL,
      idx_fingerprint: `CREATE INDEX IF NOT EXISTS idx_fingerprint ON ${this.quotedSchemaIdentifier}.idempotency_records(fingerprint)`,
      idx_expires_at: `CREATE INDEX IF NOT EXISTS idx_expires_at ON ${this.quotedSchemaIdentifier}.idempotency_records(expires_at)`
    };
    // CREATE INDEX IF NOT EXISTS locks the table also when the index exists.
    // Behind a long write transaction, that lock blocks all other writes.
    for (const name of await this.#existingObjects(Object.keys(statements))) {
      delete statements[name];
    }
    await this.#createSchema(Object.values(statements));
    // Report a user that cannot read the table now, not in each operation.
    // A read of the table waits for its lock, but this query does not.
    const { rows } = await this.#setupQuery(
      "SELECT 1 WHERE NOT has_any_column_privilege($1, 'SELECT')",
      [`${this.quotedSchemaIdentifier}.idempotency_records`]
    );
    if (rows.length > 0) {
      throw Object.assign(
        new Error("permission denied for table idempotency_records"),
        { code: "42501" }
      );
    }
  }

  /**
   * Run a setup statement with a time limit. pg.Pool closes a client whose
   * query times out. Without the limit, a stalled setup keeps its client, and
   * a retry can wait for it.
   * @param {string} text
   * @param {any[]} [values]
   * @returns {Promise<{rows: any[]}>}
   */
  #setupQuery(text, values) {
    // Keep a shorter limit of the application. The value 0 means no limit.
    const query_timeout = Math.min(
      this.pool.options?.query_timeout || SETUP_TIMEOUT_MS,
      SETUP_TIMEOUT_MS
    );
    return this.pool.query({ text, values, query_timeout });
  }

  /**
   * @param {string[]} names - tables and indexes, and "schema" for the schema
   * @returns {Promise<string[]>} the names that exist
   */
  async #existingObjects(names) {
    const { rows } = await this.#setupQuery(
      `SELECT name FROM unnest($2::text[]) AS name
        WHERE CASE name
          WHEN 'schema' THEN to_regnamespace($1) IS NOT NULL
          ELSE to_regclass($1 || '.' || name) IS NOT NULL
        END`,
      [this.quotedSchemaIdentifier, names]
    );
    return rows.map((row) => row.name);
  }

  /**
   * Run a setup statement that locks the table. The server does not see that a
   * client closed while it waits for a lock. Without a limit on the server,
   * each retry leaves a connection there.
   * @param {string} statement - a PL/pgSQL statement
   * @returns {Promise<{rows: any[]}>}
   */
  #lockingSetupQuery(statement) {
    // One command, because pg-native accepts only one in pipeline mode.
    // Keep a shorter limit of the application. The value 0 means no limit.
    const block = `BEGIN
        PERFORM set_config('lock_timeout', least(nullif(setting::int, 0), ${SETUP_LOCK_TIMEOUT_MS})::text, true)
          FROM pg_settings WHERE name = 'lock_timeout';
        ${statement};
      END`;
    return this.#setupQuery(`DO '${block.replaceAll("'", "''")}'`);
  }

  /**
   * @param {string[]} statements
   * @returns {Promise<void>}
   */
  async #createSchema(statements) {
    let denied;
    for (const statement of statements) {
      try {
        await this.#lockingSetupQuery(statement).catch((error) => {
          if (!CREATE_RACE_CODES.includes(error?.code)) throw error;
          return this.#lockingSetupQuery(statement);
        });
      } catch (error) {
        // PostgreSQL checks the privilege before IF NOT EXISTS, so 42501
        // (insufficient_privilege) also occurs when the object exists.
        if (error?.code === "42501") {
          denied = error;
          continue;
        }
        // 3F000 (no schema) or 42P01 (no table) follows from the denial.
        if (denied && ["3F000", "42P01"].includes(error?.code)) throw denied;
        throw error;
      }
    }
  }

  /**
   * Close the database connection
   * @returns {Promise<void>}
   */
  async close() {
    if (this.preparedPool) {
      await this.preparedPool.end();
    }
    await this.pool.end();
  }

  /**
   * Parse a database row into an IdempotencyRecord
   * @private
   * @param {any} row
   * @returns {IdempotencyRecord}
   */
  parseRecord(row) {
    return {
      key: row.key,
      fingerprint: row.fingerprint,
      status: row.status,
      response: row.response_status
        ? {
            status: row.response_status,
            headers: JSON.parse(row.response_headers || "{}"),
            body: row.response_body
          }
        : undefined,
      expiresAt: row.expires_at
    };
  }

  /**
   * Look up an idempotency record
   * @param {string} key
   * @param {string} fingerprint
   * @returns {Promise<{byKey: IdempotencyRecord | null, byFingerprint: IdempotencyRecord | null}>}
   */
  async lookup(key, fingerprint) {
    await this.#ensureSchema();
    const now = Date.now();

    // One round trip for the whole lookup: the TTL-purge DELETE runs as a
    // data-modifying CTE ahead of the SELECT, matching the mysql and
    // sqlite stores, where reclamation scales with traffic. The expiry
    // guard sits inside each OR arm: a table-wide `AND expires_at > $1`
    // would defeat the BitmapOr over the primary key and fingerprint
    // indexes, and it keeps expired rows invisible even when more rows
    // are expired than the purge batch of 10. ORDER BY expires_at keeps
    // the LIMIT-10 subquery on the expires_at index (a bare LIMIT makes
    // the planner seq-scan once the table grows).
    //
    // Store-owned pools run the statement on dedicated clients with the
    // statement prepared server-side (named statements are per session);
    // until a dedicated client is ready, or when one failed, the regular
    // pool serves the identical SQL.
    const result = await this.#dedicated({
      name: "idempotency_lookup",
      text: this.lookupSQL,
      values: [now, key, fingerprint]
    });

    // Disambiguate OR-matched rows by value: `key` is the primary key so at
    // most one row can match it; the fingerprint index is not unique
    // (transient concurrent 'processing' rows can share a fingerprint), and
    // any matching row leads to the same replay or conflict decision.
    let byKey = null;
    let byFingerprint = null;
    for (const row of result.rows) {
      if (!byKey && row.key === key) {
        byKey = this.parseRecord(row);
      }
      if (!byFingerprint && row.fingerprint === fingerprint) {
        byFingerprint =
          row.key === key && byKey ? byKey : this.parseRecord(row);
      }
      if (byKey && byFingerprint) break;
    }

    return { byKey, byFingerprint };
  }

  /**
   * Run a named statement on a dedicated prepared client when one is
   * ready; fall back to the regular pool otherwise. A null from the
   * dedicated pool means "no client available or the client failed", in
   * which case the regular pool serves the identical SQL and surfaces any
   * real error (e.g. the INSERT's 23505).
   *
   * @param {{name: string, text: string, values: any[]}} statement
   * @returns {Promise<{rows: any[], rowCount?: number}>}
   */
  async #dedicated(statement) {
    const prepared = this.preparedPool
      ? await this.preparedPool.query(statement)
      : null;
    return (
      prepared ?? (await this.pool.query(statement.text, statement.values))
    );
  }

  /**
   * Start processing a request
   * @param {string} key
   * @param {string} fingerprint
   * @param {number} ttlMs
   * @returns {Promise<void>}
   */
  async startProcessing(key, fingerprint, ttlMs) {
    // Read the clock after the setup, so that the wait does not use up the TTL.
    await this.#ensureSchema();
    const now = Date.now();

    // Reclaim an expired row unconditionally, so a same-key retry after
    // expiry succeeds even when the purge batch has not reached the row
    // yet (the review's finding #6: the expired row is hidden from lookup
    // but still blocked the claim with a 409). The expiry predicate matches
    // the lookup guard exactly, so every row lookup hides is reclaimable.
    const reclaimed = await this.#dedicated({
      name: "idempotency_reclaim",
      text: `UPDATE ${this.quotedSchemaIdentifier}.idempotency_records
       SET fingerprint = $2, status = 'processing', expires_at = $3,
           response_status = NULL, response_headers = NULL, response_body = NULL
       WHERE key = $1 AND expires_at <= $4`,
      values: [key, fingerprint, now + ttlMs, now]
    });
    if (reclaimed.rowCount > 0) {
      return;
    }

    try {
      await this.#dedicated({
        name: "idempotency_insert",
        text: `INSERT INTO ${this.quotedSchemaIdentifier}.idempotency_records (key, fingerprint, status, expires_at)
       VALUES ($1, $2, 'processing', $3)`,
        values: [key, fingerprint, now + ttlMs]
      });
    } catch (error) {
      if (error?.code === "23505") {
        throw new IdempotencyKeyExistsError(
          `Idempotency key already exists: ${key}`,
          { cause: error }
        );
      }
      throw error;
    }
  }

  /**
   * Mark a request as complete
   * @param {string} key
   * @param {{status: number, headers: Record<string, string>, body: string}} response
   * @returns {Promise<void>}
   */
  async complete(key, response) {
    await this.#ensureSchema();
    const result = await this.#dedicated({
      name: "idempotency_update",
      text: `UPDATE ${this.quotedSchemaIdentifier}.idempotency_records
       SET status = 'complete',
           response_status = $1,
           response_headers = $2,
           response_body = $3
       WHERE key = $4`,
      values: [
        response.status,
        JSON.stringify(response.headers),
        response.body,
        key
      ]
    });

    if (result.rowCount === 0) {
      throw new Error(`No record found for key: ${key}`);
    }
  }
}
