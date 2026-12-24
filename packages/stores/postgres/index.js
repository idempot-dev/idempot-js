/**
 * @typedef {import("@idempot/core").IdempotencyRecord} IdempotencyRecord
 * @typedef {import("@idempot/core").IdempotencyStore} IdempotencyStore
 */

import { createRequire } from "node:module";
import { IdempotencyKeyExistsError } from "@idempot/core";
import { PreparedStatementPool } from "./prepared-statement-pool.js";

const require = createRequire(import.meta.url);

const SETUP_TIMEOUT_MS = 5000;
// CREATE INDEX blocks the writes of all instances while it waits for its lock.
// Keep the wait well below the store timeout of the middlewares (500 ms).
const INDEX_LOCK_TIMEOUT_MS = 100;
// pg.Pool closes a client whose query fails, so each new attempt costs a
// connection.
const TABLE_LOCK_TIMEOUT_MS = 1000;
// End before SETUP_TIMEOUT_MS, so that the log names the lock as the cause.
const CREATE_TABLE_RETRY_MS = 4000;
const LOCK_NOT_AVAILABLE = "55P03";
const INDEXED_COLUMNS = ["fingerprint", "expires_at"];

/**
 * @param {string} value
 * @returns {string} an SQL string literal
 */
const quoteLiteral = (value) => `'${value.replaceAll("'", "''")}'`;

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
   * True after this instance started to create the missing indexes.
   * @type {boolean}
   */
  #indexesStarted = false;

  /** @type {string | undefined} */
  #loggedCause;

  #closed = false;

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
    void this.#ensureSchema();
  }

  /**
   * Wait for the schema setup, at most SETUP_TIMEOUT_MS. A setup that failed,
   * or that is not done in that time, runs again on the next call.
   * @returns {Promise<void>}
   */
  #ensureSchema() {
    if (this.#schemaReady === null) {
      const setup = this.initSchema();
      /** @type {Promise<void>} */
      const ready = new Promise((resolve, reject) => {
        this.#resolveReady = resolve;
        const fail = (error) => {
          clearTimeout(timer);
          if (this.#schemaReady === ready) {
            this.#schemaReady = null;
          }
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
      // The constructor does not wait for the setup, so report the cause here.
      ready.catch((error) => this.#logFailure(error));
    }
    return this.#schemaReady;
  }

  /**
   * Log a failed setup, but not the same cause again and again.
   * @param {any} error
   */
  #logFailure(error) {
    // Some connection errors have an empty message.
    const cause = [error.code, error.message].join();
    if (this.#closed || cause === this.#loggedCause) {
      return;
    }
    this.#loggedCause = cause;
    console.error("Failed to set up the idempotency schema:", error);
  }

  /**
   * Initialize the database schema. The store needs only the table, so the
   * indexes can follow later.
   * @returns {Promise<void>}
   */
  async initSchema() {
    const deadline = Date.now() + CREATE_TABLE_RETRY_MS;
    // The CREATE statements need more privileges, and CREATE INDEX locks the
    // table, also when the index exists.
    const existing = await this.#existingObjects();
    if (!existing.includes("idempotency_records")) {
      await this.#createTable(deadline);
    }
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
    // A late setup and its retry can both get here.
    if (this.#indexesStarted) {
      return;
    }
    this.#indexesStarted = true;
    // Operations do not wait for the indexes. An error here means that the
    // connection is lost or closed. The next instance tries again.
    this.#createIndexes(existing).catch(() => {});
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
   * @returns {Promise<string[]>} the names of the table and its indexes
   */
  async #existingObjects() {
    const { rows } = await this.#setupQuery(
      `SELECT 'idempotency_records' AS name WHERE to_regclass($1) IS NOT NULL
       UNION ALL
       SELECT relname::text FROM pg_index JOIN pg_class ON oid = indexrelid
       WHERE indrelid = to_regclass($1)`,
      [`${this.quotedSchemaIdentifier}.idempotency_records`]
    );
    return rows.map((row) => row.name);
  }

  /**
   * Run CREATE statements with a limit for the wait on a lock. The server does
   * not see that a client closed while it waits. Without a limit on the server,
   * each retry leaves a connection there.
   * @param {string} statements - PL/pgSQL statements
   * @param {number} lockTimeout - in milliseconds
   * @returns {Promise<{rows: any[]}>}
   */
  #create(statements, lockTimeout) {
    // One command, because pg-native accepts only one in pipeline mode.
    // Keep a shorter limit of the application. The value 0 means no limit.
    const block = `BEGIN
        PERFORM set_config('lock_timeout', least(nullif(setting::int, 0), ${lockTimeout})::text, true)
          FROM pg_settings WHERE name = 'lock_timeout';
        ${statements};
      END`;
    return this.#setupQuery(`DO ${quoteLiteral(block)}`);
  }

  /**
   * @param {number} deadline - the time of the last attempt
   * @returns {Promise<void>}
   */
  async #createTable(deadline) {
    for (;;) {
      try {
        return await this.#tryCreateTable();
      } catch (error) {
        // Usually another instance creates the table now.
        const locked = error.code === LOCK_NOT_AVAILABLE;
        if (!locked || Date.now() >= deadline) {
          throw error;
        }
      }
    }
  }

  /**
   * @returns {Promise<void>}
   */
  async #tryCreateTable() {
    const schema = this.quotedSchemaIdentifier;
    try {
      await this.#create(
        `IF to_regnamespace(${quoteLiteral(schema)}) IS NULL THEN
          CREATE SCHEMA ${schema};
        END IF;
        CREATE TABLE IF NOT EXISTS ${schema}.idempotency_records (
          key TEXT PRIMARY KEY,
          fingerprint TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('processing', 'complete')),
          response_status INTEGER,
          response_headers TEXT,
          response_body TEXT,
          expires_at BIGINT NOT NULL
        )`,
        TABLE_LOCK_TIMEOUT_MS
      );
    } catch (error) {
      // Another instance can create the table at the same time.
      const existing = await this.#existingObjects();
      if (!existing.includes("idempotency_records")) {
        throw error;
      }
    }
  }

  /**
   * @param {string[]} existing - names of the indexes that exist
   * @returns {Promise<void>}
   */
  async #createIndexes(existing) {
    let failure;
    // Without IF NOT EXISTS, which hides that another table uses the name.
    for (const column of INDEXED_COLUMNS) {
      if (existing.includes(`idx_${column}`)) {
        continue;
      }
      try {
        await this.#create(
          `CREATE INDEX idx_${column} ON ${this.quotedSchemaIdentifier}.idempotency_records(${column})`,
          INDEX_LOCK_TIMEOUT_MS
        );
      } catch (error) {
        failure = error;
      }
    }
    if (!failure) {
      return;
    }
    // Another instance can create the indexes at the same time.
    const names = await this.#existingObjects();
    const missing = INDEXED_COLUMNS.map((column) => `idx_${column}`).filter(
      (name) => !names.includes(name)
    );
    if (missing.length > 0) {
      console.error(
        `The idempotency store is slower, because indexes are missing: ${missing.join(", ")}`,
        failure
      );
    }
  }

  /**
   * Close the database connection
   * @returns {Promise<void>}
   */
  async close() {
    this.#closed = true;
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
      // pg returns a BIGINT as text.
      expiresAt: Number(row.expires_at)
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
      values: [now, key, fingerprint],
      repeatable: true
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
      if (byKey && byFingerprint) {
        break;
      }
    }

    return { byKey, byFingerprint };
  }

  /**
   * Run a named statement on a dedicated prepared client when one is
   * ready; fall back to the regular pool otherwise. A null from the
   * dedicated pool means "no client available, or a repeatable statement
   * failed", in which case the regular pool serves the identical SQL and
   * surfaces any real error.
   * A claim is not repeatable: if the first run took the key, a second run
   * reports a conflict with the row of the same request.
   *
   * @param {{name: string, text: string, values: any[], repeatable?: boolean}} statement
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
      ],
      repeatable: true
    });

    if (result.rowCount === 0) {
      throw new Error(`No record found for key: ${key}`);
    }
  }
}
