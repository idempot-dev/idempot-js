/**
 * @typedef {import("@idempot/core").IdempotencyRecord} IdempotencyRecord
 * @typedef {import("@idempot/core").IdempotencyStore} IdempotencyStore
 * @typedef {import("@idempot/core").LookupResult} LookupResult
 * @typedef {import("@idempot/core").StoredResponse} StoredResponse
 */

// @ts-nocheck - bun:sqlite and bun:sql are only available in Bun runtime
/* global require -- Bun supplies it in ES modules */
import { Database } from "bun:sqlite";
import { IdempotencyClaimLostError } from "@idempot/core";
import {
  MYSQL_LOCK_ERRORS,
  POSTGRES_LOCK_NOT_AVAILABLE,
  SQLITE_SCHEMA,
  createPostgresIndexes,
  createPostgresTableSql,
  prepareMysqlTable,
  retryOnMysqlDeadlock,
  toClaimError,
  toRecord
} from "@idempot/core/sql-store";
import { CONNECT_TIMEOUT_MS, StoreSetup } from "@idempot/core/store-setup";

// Bun opens a string without the slashes, such as mysql:3306/app, as PostgreSQL.
const POSTGRES_SCHEME = /^\s*postgres(ql)?:\/\//i;
const MYSQL_SCHEME = /^\s*(mysql2?|mariadb):\/\//i;
const SERVER_ADDRESS = /^(?!\s*(sqlite|file):)[^/]*@/i;

const CONNECT_TIMEOUT_OPTIONS = [
  "connectionTimeout",
  "connection_timeout",
  "connectTimeout",
  "connect_timeout"
];

// The setup tries again after a lock error, so an attempt can be short.
const TABLE_LOCK_TIMEOUT_MS = 100;

// bun:sqlite is synchronous, so the wait for a lock blocks the event loop, and
// the waits of concurrent operations add up. With this value, the three attempts
// of a single lookup and the delays between them take approximately the default
// store timeout of the middlewares (500 ms).
const SQLITE_BUSY_TIMEOUT_MS = 100;

const LOCK_ERRORS = [...MYSQL_LOCK_ERRORS, POSTGRES_LOCK_NOT_AVAILABLE];

/**
 * Limit the wait of a PostgreSQL statement for a lock. Without a limit, a
 * blocked statement stays on the server after its connection closes.
 * @param {string} statement
 * @param {number} lockTimeoutMs
 * @returns {string}
 */
function withLockLimit(statement, lockTimeoutMs) {
  return `SET LOCAL lock_timeout = '${lockTimeoutMs}ms'; ${statement}`;
}

/**
 * @param {any} result - of a write on PostgreSQL or MySQL
 * @returns {number} the number of rows. MySQL counts only rows that changed.
 */
function writtenRows(result) {
  // Bun 1.3 sets only count on PostgreSQL, and only affectedRows on MySQL.
  return Number(result.affectedRows ?? result.count);
}

/**
 * @typedef {Object} BunSqlIdempotencyStoreOptions
 * @property {boolean} [lazy=false] - Don't create connection until first query
 * @property {number} [connectionTimeout=4] - Limit in seconds for a connection attempt to PostgreSQL or MySQL
 * @property {import("bun").SQL.PostgresOrMySQLOptions["tls"]} [tls] - TLS for connections to PostgreSQL or MySQL
 * @property {boolean} [allowPublicKeyRetrieval] - MySQL only: log in without TLS with a public key that the server sends. An attacker on the network can replace the key and recover the password. Bun 1.4 and later do this only if the value is `true`. Bun 1.3 and earlier do it by default.
 */

/**
 * @implements {IdempotencyStore}
 */
export class BunSqlIdempotencyStore {
  /**
   * @type {import("bun").SQL | Database}
   */
  db;

  /**
   * @type {boolean}
   */
  isSqlite;

  /**
   * @type {boolean}
   */
  isMySQL;

  /**
   * @type {boolean}
   */
  isPostgres;

  /** @type {string} */
  #connectionString;

  /** @type {BunSqlIdempotencyStoreOptions} */
  #options;

  #setup = new StoreSetup(LOCK_ERRORS);

  /**
   * @param {string} connectionString - Database connection string or path
   * @param {BunSqlIdempotencyStoreOptions} [options]
   */
  constructor(connectionString, options = {}) {
    this.isSqlite = this.isSqliteConnection(connectionString);
    this.isMySQL = this.isMySqlConnection(connectionString);
    this.isPostgres = this.isPostgresConnection(connectionString);
    this.#connectionString = connectionString;
    this.#options = CONNECT_TIMEOUT_OPTIONS.some(
      (name) => options[name] !== undefined
    )
      ? options
      : { ...options, connectionTimeout: CONNECT_TIMEOUT_MS / 1000 };

    if (this.isSqlite) {
      if (SERVER_ADDRESS.test(connectionString)) {
        // Do not log the string, because it can contain a password.
        console.error(
          "The idempotency store uses a SQLite file, but the connection string looks like a server address. A server address needs a scheme, for example postgres:// or mysql://"
        );
      }
      const sqlitePath = this.normalizeSqlitePath(connectionString);
      this.db = new Database(sqlitePath);
      this.db.run(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`);
      void this.initSchema();
    } else {
      const { SQL } = require("bun");
      this.db = new SQL(connectionString, this.#options);
    }
  }

  /**
   * Normalize SQLite path for bun:sqlite
   * @param {string} [connectionString]
   * @returns {string}
   */
  normalizeSqlitePath(connectionString) {
    if (!connectionString) {
      return "./idempotency.db";
    }

    const lower = connectionString.toLowerCase();

    if (lower === ":memory:") {
      return ":memory:";
    }

    if (lower === "sqlite://:memory:") {
      return ":memory:";
    }

    if (lower.startsWith("sqlite://")) {
      return connectionString.slice("sqlite://".length);
    }

    if (lower.startsWith("file://")) {
      return connectionString.slice("file://".length);
    }

    if (lower.startsWith("sqlite:")) {
      return connectionString.slice("sqlite:".length);
    }

    return connectionString;
  }

  /**
   * Check if connection string is SQLite
   * @param {string} [connectionString]
   * @returns {boolean}
   */
  isSqliteConnection(connectionString) {
    return (
      !this.isMySqlConnection(connectionString) &&
      !this.isPostgresConnection(connectionString)
    );
  }

  /**
   * Check if connection string is MySQL
   * @param {string} [connectionString]
   * @returns {boolean}
   */
  isMySqlConnection(connectionString) {
    return MYSQL_SCHEME.test(connectionString);
  }

  /**
   * Check if connection string is PostgreSQL
   * @param {string} [connectionString]
   * @returns {boolean}
   */
  isPostgresConnection(connectionString) {
    return POSTGRES_SCHEME.test(connectionString);
  }

  /**
   * Initialize database schema with tables and indexes
   * @private
   * @returns {void | Promise<void>}
   */
  initSchema() {
    if (this.isSqlite) {
      this.db.exec(SQLITE_SCHEMA);
    }
  }

  /**
   * Open the connection of the setup. It is not a connection of the pool,
   * because close() of a Bun pool never resolves if one of its queries got no
   * reply.
   * @private
   * @returns {import("bun").SQL}
   */
  openSetupConnection() {
    const { SQL } = require("bun");
    return new SQL(this.#connectionString, { ...this.#options, max: 1 });
  }

  /**
   * Wait until the table exists.
   * @returns {Promise<void> | undefined}
   */
  #ready() {
    if (this.isSqlite) {
      return;
    }
    return this.#setup.ready(async () => {
      const postgresIndexes = await this.#onSetupConnection(
        (connection, retryLocked) =>
          retryLocked(() =>
            this.isMySQL
              ? prepareMysqlTable((sql) => connection.unsafe(sql), {
                  tableName: "idempotency_records",
                  isClosed: () => this.#setup.closed
                })
              : this.#preparePostgresTable(connection)
          )
      );
      // Operations do not wait for the indexes.
      if (postgresIndexes) {
        void this.#createPostgresIndexes(postgresIndexes);
      }
    });
  }

  /**
   * Run statements on a separate connection, for at most 5 seconds, and close
   * the connection.
   * @template T
   * @param {(connection: import("bun").ReservedSQL, retryLocked: Function) => Promise<T>} work
   * @returns {Promise<T>}
   */
  #onSetupConnection(work) {
    return this.#setup.run(() => {
      if (this.#setup.closed) {
        throw new Error("The idempotency store is closed");
      }
      const db = this.openSetupConnection();
      const close = (connection) => {
        connection?.close({ timeout: 0 }).catch(() => {});
        // This can stay pending, so do not wait for it.
        db.close().catch(() => {});
      };
      return { connect: () => db.reserve(), close, closeLate: close };
    }, work);
  }

  /**
   * @param {import("bun").ReservedSQL} connection
   * @returns {Promise<string[]>} the names of the indexes that existed
   */
  async #preparePostgresTable(connection) {
    // The CREATE statements need more privileges, and CREATE INDEX locks the
    // table, also when the index exists.
    const indexes = await this.#postgresIndexes(connection);
    // The primary key is also an index, so no index means no table.
    if (indexes.length === 0) {
      await this.#createPostgresTable(connection);
    }

    return indexes;
  }

  /**
   * Create the missing indexes, each on its own connection with its own limit.
   * @param {string[]} existing - names of the indexes that exist
   * @returns {Promise<void>} never rejects
   */
  #createPostgresIndexes(existing) {
    return createPostgresIndexes(existing, {
      table: "idempotency_records",
      create: (statement, lockTimeoutMs) =>
        this.#onSetupConnection((connection) =>
          connection.unsafe(withLockLimit(statement, lockTimeoutMs))
        ),
      findIndexes: () =>
        this.#onSetupConnection((connection) =>
          this.#postgresIndexes(connection)
        ),
      isClosed: () => this.#setup.closed
    });
  }

  /**
   * @param {import("bun").ReservedSQL} connection
   * @returns {Promise<string[]>} the names of the indexes of the table in the
   *   schema where CREATE TABLE puts it
   */
  async #postgresIndexes(connection) {
    const rows = await connection.unsafe(
      `SELECT indexname AS name
       FROM pg_indexes
       WHERE schemaname = current_schema()
         AND tablename = 'idempotency_records'`
    );
    return rows.map(({ name }) => name);
  }

  /**
   * @param {import("bun").ReservedSQL} connection
   * @returns {Promise<void>}
   */
  async #createPostgresTable(connection) {
    try {
      await connection.unsafe(
        withLockLimit(
          createPostgresTableSql("idempotency_records"),
          TABLE_LOCK_TIMEOUT_MS
        )
      );
    } catch (error) {
      // The table can exist here: another instance created it at the same
      // time, or the user can use the table but not create it.
      const tables = await connection
        .unsafe(
          `SELECT 1 FROM information_schema.tables
           WHERE table_schema = current_schema()
             AND table_name = 'idempotency_records'`
        )
        .catch(() => []);
      if (tables.length === 0) {
        throw error;
      }
    }
  }

  /**
   * Close the database connection
   * @returns {Promise<void>}
   */
  async close() {
    if (this.isSqlite) {
      void this.db.close();
    } else {
      this.#setup.close();
      return this.db.close();
    }
  }

  /**
   * Look up an idempotency record by key and fingerprint
   * @param {string} key - The request key
   * @param {string} fingerprint - The request fingerprint
   * @returns {Promise<LookupResult>}
   */
  async lookup(key, fingerprint) {
    await this.#ready();
    const now = Date.now();

    if (this.isSqlite) {
      this.db
        .prepare(
          "DELETE FROM idempotency_records WHERE expires_at <= ? LIMIT 10"
        )
        .run(now);

      // The expiry guard on each SELECT keeps expired records invisible
      // even when more rows are expired than the purge batch of 10.
      const byKeyRow = this.db
        .prepare(
          "SELECT * FROM idempotency_records WHERE key = ? AND expires_at > ?"
        )
        .get(key, now);

      const byFingerprintRow = this.db
        .prepare(
          "SELECT * FROM idempotency_records WHERE fingerprint = ? AND expires_at > ?"
        )
        .get(fingerprint, now);

      return {
        byKey: toRecord(byKeyRow),
        byFingerprint: toRecord(byFingerprintRow)
      };
    } else {
      if (this.isMySQL) {
        await this.#purgeMysql(now);
      } else {
        // PostgreSQL doesn't support LIMIT in DELETE, use subquery. Without the
        // ORDER BY, PostgreSQL can read the whole table in each lookup after a
        // purge of many records, until it updates the statistics of the table.
        // Without "+ 0", it can read all expired records for the same reason.
        await this.db.unsafe(
          "DELETE FROM idempotency_records WHERE key IN (SELECT key FROM idempotency_records WHERE expires_at <= $1 ORDER BY expires_at LIMIT 10) AND expires_at + 0 <= $1",
          [now]
        );
      }

      const keyColumn = this.isMySQL ? "`key`" : '"key"';
      const paramPlaceholder = this.isMySQL ? "?" : "$1";
      const expiresPlaceholder = this.isMySQL ? "?" : "$2";

      // The expiry guard on each SELECT keeps expired records invisible
      // even when more rows are expired than the purge batch of 10.
      const [byKeyResult, byFingerprintResult] = await Promise.all([
        this.db.unsafe(
          `SELECT * FROM idempotency_records WHERE ${keyColumn} = ${paramPlaceholder} AND expires_at > ${expiresPlaceholder}`,
          [key, now]
        ),
        this
          .db`SELECT * FROM idempotency_records WHERE fingerprint = ${fingerprint} AND expires_at > ${now}`
      ]);

      return {
        byKey: toRecord(byKeyResult[0]),
        byFingerprint: toRecord(byFingerprintResult[0])
      };
    }
  }

  /**
   * Delete at most 10 expired records by primary key. A delete by `expires_at`
   * locks the index entry before the row, and also the entry of the next
   * record. It can then deadlock with `complete`, which locks the row first.
   * @param {number} now
   * @returns {Promise<void>}
   */
  async #purgeMysql(now) {
    // Parallel lookups must not all purge the same records, so each one takes
    // 10 at random.
    const expired = await this.db.unsafe(
      "SELECT `key` FROM (SELECT `key` FROM idempotency_records WHERE expires_at <= ? LIMIT 100) AS expired ORDER BY RAND() LIMIT 10",
      [now]
    );
    if (expired.length === 0) {
      return;
    }
    // A request can claim or complete a record after the read, so compare the
    // time again. Without "+ 0", MySQL can use the index on expires_at.
    await this.db.unsafe(
      `DELETE FROM idempotency_records WHERE \`key\` IN (${expired.map(() => "?").join(", ")}) AND expires_at + 0 <= ?`,
      [...expired.map(({ key }) => key), now]
    );
  }

  /**
   * Start processing a request
   * @param {string} key - The request key
   * @param {string} fingerprint - The request fingerprint
   * @param {number} ttlMs - Time to live in milliseconds
   * @param {{lockTtlMs: number}} [lock] - Time that the claim holds the key, in place of `ttlMs`
   * @returns {Promise<{expiresAt: number}>} The claim, to give to `complete`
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
    if (this.isSqlite) {
      const reclaimed = this.db
        .prepare(
          `
        UPDATE idempotency_records
        SET fingerprint = ?, status = 'processing', expires_at = ?,
            response_status = NULL, response_headers = NULL, response_body = NULL
        WHERE key = ? AND expires_at <= ?
      `
        )
        .run(fingerprint, claim.expiresAt, key, now);
      if (reclaimed.changes > 0) {
        return claim;
      }
    } else {
      const keyColumn = this.isMySQL ? "`key`" : '"key"';
      const reclaimSql = `UPDATE idempotency_records SET fingerprint = ${this.isMySQL ? "?" : "$2"}, status = 'processing', expires_at = ${this.isMySQL ? "?" : "$3"}, response_status = NULL, response_headers = NULL, response_body = NULL WHERE ${keyColumn} = ${this.isMySQL ? "?" : "$1"} AND expires_at <= ${this.isMySQL ? "?" : "$4"}`;
      const reclaimParams = this.isMySQL
        ? [fingerprint, claim.expiresAt, key, now]
        : [key, fingerprint, claim.expiresAt, now];
      const reclaimed = await this.db.unsafe(reclaimSql, reclaimParams);
      if (writtenRows(reclaimed) > 0) {
        return claim;
      }
    }

    try {
      if (this.isSqlite) {
        this.db
          .prepare(
            `
        INSERT INTO idempotency_records
        (key, fingerprint, status, expires_at)
        VALUES (?, ?, 'processing', ?)
      `
          )
          .run(key, fingerprint, claim.expiresAt);
      } else {
        const keyColumn = this.isMySQL ? "`key`" : '"key"';

        if (this.isMySQL) {
          await this.db.unsafe(
            `INSERT INTO idempotency_records (${keyColumn}, fingerprint, status, expires_at) VALUES (?, ?, 'processing', ?)`,
            [key, fingerprint, claim.expiresAt]
          );
        } else {
          await this.db.unsafe(
            `INSERT INTO idempotency_records (${keyColumn}, fingerprint, status, expires_at) VALUES ($1, $2, 'processing', $3)`,
            [key, fingerprint, claim.expiresAt]
          );
        }
      }
    } catch (error) {
      throw toClaimError(error, key);
    }
    return claim;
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
    await this.#ready();
    const expiresAt = claimed ? Date.now() + claimed.ttlMs : null;
    const saved = await this.#saveResponse(key, response, {
      expiresAt,
      claimedAt: claimed?.claim.expiresAt ?? null
    });
    if (!saved) {
      throw claimed
        ? new IdempotencyClaimLostError(`Claim lost for key: ${key}`)
        : new Error(`No record found for key: ${key}`);
    }
  }

  /**
   * @param {string} key
   * @param {StoredResponse} response
   * @param {{expiresAt: number | null, claimedAt: number | null}} times - the new expiry time, and the
   *   expiry time that the record must have. With `null`, the record keeps its time and can have any.
   * @returns {Promise<boolean>} whether the record exists and has the response
   */
  async #saveResponse(key, response, { expiresAt, claimedAt }) {
    const values = [
      response.status,
      JSON.stringify(response.headers),
      response.body
    ];

    if (this.isSqlite) {
      const result = this.db
        .prepare(
          `
        UPDATE idempotency_records
        SET status = 'complete',
            response_status = ?,
            response_headers = ?,
            response_body = ?,
            expires_at = COALESCE(?, expires_at)
        WHERE key = ? AND expires_at = COALESCE(?, expires_at)
      `
        )
        .run(...values, expiresAt, key, claimedAt);
      return result.changes > 0;
    }

    if (!this.isMySQL) {
      const result = await this.db.unsafe(
        `UPDATE idempotency_records SET status = 'complete', response_status = $1, response_headers = $2, response_body = $3, expires_at = COALESCE($4, expires_at) WHERE "key" = $5 AND expires_at = COALESCE($6, expires_at)`,
        [...values, expiresAt, key, claimedAt]
      );
      return writtenRows(result) > 0;
    }

    const result = await this.#saveOnMysql(
      "UPDATE idempotency_records SET status = 'complete', response_status = ?, response_headers = ?, response_body = ?, expires_at = COALESCE(?, expires_at) WHERE `key` = ? AND expires_at = COALESCE(?, expires_at)",
      [...values, expiresAt, key, claimedAt]
    );
    if (writtenRows(result) > 0) {
      return true;
    }
    // The record can already have this response and this expiry time.
    const rows = await this.db.unsafe(
      "SELECT 1 FROM idempotency_records WHERE `key` = ? AND status = 'complete' AND expires_at = COALESCE(?, expires_at)",
      [key, expiresAt]
    );
    return rows.length > 0;
  }

  /**
   * Run an update, and run it again after a deadlock. Other statements, such as
   * the purge of an earlier version of the store, can lock the index entry of a
   * record before its row, and the update locks them in the reverse order.
   * MySQL then undoes one of the two statements.
   * @param {string} sql
   * @param {any[]} values
   */
  #saveOnMysql(sql, values) {
    return retryOnMysqlDeadlock(() => this.db.unsafe(sql, values));
  }
}
