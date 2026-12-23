/**
 * @typedef {import("@idempot/core").IdempotencyRecord} IdempotencyRecord
 * @typedef {import("@idempot/core").IdempotencyStore} IdempotencyStore
 */

// @ts-nocheck - bun:sqlite and bun:sql are only available in Bun runtime
import { Database } from "bun:sqlite";
import { IdempotencyKeyExistsError } from "@idempot/core";

/**
 * @typedef {Object} BunSqlIdempotencyStoreOptions
 * @property {boolean} [lazy=false] - Don't create connection until first query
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

  /**
   * Set after the first successful ensureSchema() so DDL runs once per store
   * instead of on every operation.
   *
   * @type {boolean}
   */
  schemaReady;

  /**
   * @param {string} connectionString - Database connection string or path
   * @param {BunSqlIdempotencyStoreOptions} [options]
   */
  constructor(connectionString, options = {}) {
    this.isSqlite = this.isSqliteConnection(connectionString);
    this.isMySQL = this.isMySqlConnection(connectionString);
    this.isPostgres = this.isPostgresConnection(connectionString);
    this.schemaReady = false;

    if (this.isSqlite) {
      const sqlitePath = this.normalizeSqlitePath(connectionString);
      this.db = new Database(sqlitePath);
      this.initSchema();
    } else {
      const { SQL } = require("bun");
      this.db = new SQL(connectionString || "sqlite://idempotency.db", options);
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
    if (!connectionString) return true;

    const lower = connectionString.toLowerCase();

    if (lower === ":memory:" || lower === "sqlite://:memory:") return true;
    if (lower.includes("postgres") || lower.includes("postgresql"))
      return false;
    if (lower.includes("mysql") || lower.includes("mariadb")) return false;

    return (
      lower.startsWith("sqlite://") ||
      lower.startsWith("sqlite:") ||
      /\.db$/.test(connectionString) ||
      /\.sqlite$/.test(connectionString) ||
      /\.sqlite3$/.test(connectionString)
    );
  }

  /**
   * Check if connection string is MySQL
   * @param {string} [connectionString]
   * @returns {boolean}
   */
  isMySqlConnection(connectionString) {
    if (!connectionString) return false;
    const lower = connectionString.toLowerCase();
    return lower.includes("mysql") || lower.includes("mariadb");
  }

  /**
   * Check if connection string is PostgreSQL
   * @param {string} [connectionString]
   * @returns {boolean}
   */
  isPostgresConnection(connectionString) {
    if (!connectionString) return false;
    const lower = connectionString.toLowerCase();
    return lower.includes("postgres") || lower.includes("postgresql");
  }

  /**
   * Initialize database schema with tables and indexes
   * @private
   * @returns {void | Promise<void>}
   */
  initSchema() {
    if (this.isSqlite) {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS idempotency_records (
          key TEXT PRIMARY KEY,
          fingerprint TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('processing', 'complete')),
          response_status INTEGER,
          response_headers TEXT,
          response_body TEXT,
          expires_at INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_fingerprint
          ON idempotency_records(fingerprint);

        CREATE INDEX IF NOT EXISTS idx_expires_at
          ON idempotency_records(expires_at);
      `);
    }
  }

  /**
   * Ensure schema exists for non-SQLite databases
   * @private
   * @returns {Promise<void>}
   */
  async ensureSchema() {
    if (this.isSqlite || this.schemaReady) {
      return;
    }

    // The CREATE statements need more privileges, and on PostgreSQL CREATE INDEX
    // locks the table, also when the index exists.
    const indexes = await this.existingIndexes();
    // The primary key is also an index, so no index means no table.
    if (indexes.length === 0) {
      await this.createTable();
    }

    // The table is usable, so other operations do not wait for the indexes, and
    // only one operation of this instance creates them.
    if (this.schemaReady) return;
    this.schemaReady = true;

    // On PostgreSQL, the wait for the table lock blocks the writes of all
    // instances. Keep it well below the default store timeout of the
    // middlewares (500 ms). The next instance tries again.
    const lockLimit = this.isMySQL ? "" : "SET LOCAL lock_timeout = '100ms'; ";
    for (const column of ["fingerprint", "expires_at"]) {
      if (indexes.includes(`idx_${column}`)) continue;
      try {
        await this.db.unsafe(
          `${lockLimit}CREATE INDEX idx_${column} ON idempotency_records(${column})`
        );
      } catch {
        // The index exists, or the store works without it, but slower.
      }
    }
  }

  /**
   * @private
   * @returns {Promise<string[]>} the names of the indexes of the table in the
   *   schema where CREATE TABLE puts it
   */
  async existingIndexes() {
    const rows = await this.db.unsafe(
      this.isMySQL
        ? `SELECT LOWER(index_name) AS name
           FROM information_schema.statistics
           WHERE table_schema = DATABASE()
             AND table_name = 'idempotency_records'`
        : `SELECT indexname AS name
           FROM pg_indexes
           WHERE schemaname = current_schema()
             AND tablename = 'idempotency_records'`
    );
    return rows.map(({ name }) => name);
  }

  /**
   * @private
   * @returns {Promise<void>}
   */
  async createTable() {
    const keyColumn = this.isMySQL ? "`key`" : '"key"';

    try {
      if (this.isMySQL) {
        await this.db.unsafe(`
            CREATE TABLE IF NOT EXISTS idempotency_records (
              ${keyColumn} VARCHAR(255) PRIMARY KEY,
              fingerprint VARCHAR(255) NOT NULL,
              status VARCHAR(50) NOT NULL,
              response_status INT,
              response_headers TEXT,
              response_body TEXT,
              expires_at BIGINT NOT NULL
            )
          `);
      } else {
        await this.db.unsafe(`
            CREATE TABLE IF NOT EXISTS idempotency_records (
              ${keyColumn} TEXT PRIMARY KEY,
              fingerprint TEXT NOT NULL,
              status TEXT NOT NULL,
              response_status INT,
              response_headers TEXT,
              response_body TEXT,
              expires_at BIGINT NOT NULL
            )
          `);
      }
    } catch (error) {
      // The table can exist here: another instance created it at the same
      // time, or the user can use the table but not create it.
      const tables = await this.db.unsafe(
        `SELECT 1 FROM information_schema.tables
         WHERE table_schema = ${this.isMySQL ? "DATABASE()" : "current_schema()"}
           AND table_name = 'idempotency_records'`
      );
      if (tables.length === 0) throw error;
    }
  }

  /**
   * Close the database connection
   * @returns {Promise<void>}
   */
  async close() {
    if (this.isSqlite) {
      this.db.close();
    } else {
      return this.db.close();
    }
  }

  /**
   * Parse a database row into an IdempotencyRecord
   * @private
   * @param {any} row - The database row to parse
   * @returns {IdempotencyRecord | null}
   */
  parseRecord(row) {
    if (!row) return null;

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
   * Look up an idempotency record by key and fingerprint
   * @param {string} key - The request key
   * @param {string} fingerprint - The request fingerprint
   * @returns {Promise<{byKey: IdempotencyRecord | null, byFingerprint: IdempotencyRecord | null}>}
   */
  async lookup(key, fingerprint) {
    await this.ensureSchema();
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
        byKey: this.parseRecord(byKeyRow),
        byFingerprint: this.parseRecord(byFingerprintRow)
      };
    } else {
      // PostgreSQL doesn't support LIMIT in DELETE, use subquery
      const deleteSql = this.isPostgres
        ? "DELETE FROM idempotency_records WHERE key IN (SELECT key FROM idempotency_records WHERE expires_at <= $1 LIMIT 10)"
        : "DELETE FROM idempotency_records WHERE expires_at <= ? LIMIT 10";
      const deleteParams = [now];
      await this.db.unsafe(deleteSql, deleteParams);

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
        byKey: this.parseRecord(byKeyResult[0]),
        byFingerprint: this.parseRecord(byFingerprintResult[0])
      };
    }
  }

  /**
   * Start processing a request
   * @param {string} key - The request key
   * @param {string} fingerprint - The request fingerprint
   * @param {number} ttlMs - Time to live in milliseconds
   * @returns {Promise<void>}
   */
  async startProcessing(key, fingerprint, ttlMs) {
    await this.ensureSchema();
    const now = Date.now();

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
        .run(fingerprint, now + ttlMs, key, now);
      if (reclaimed.changes > 0) {
        return;
      }
    } else {
      const keyColumn = this.isMySQL ? "`key`" : '"key"';
      const reclaimSql = `UPDATE idempotency_records SET fingerprint = ${this.isMySQL ? "?" : "$2"}, status = 'processing', expires_at = ${this.isMySQL ? "?" : "$3"}, response_status = NULL, response_headers = NULL, response_body = NULL WHERE ${keyColumn} = ${this.isMySQL ? "?" : "$1"} AND expires_at <= ${this.isMySQL ? "?" : "$4"}`;
      const reclaimParams = this.isMySQL
        ? [fingerprint, now + ttlMs, key, now]
        : [key, fingerprint, now + ttlMs, now];
      const reclaimed = await this.db.unsafe(reclaimSql, reclaimParams);
      if ((reclaimed.changes ?? 0) > 0) {
        return;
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
          .run(key, fingerprint, Date.now() + ttlMs);
      } else {
        const keyColumn = this.isMySQL ? "`key`" : '"key"';

        if (this.isMySQL) {
          await this.db.unsafe(
            `INSERT INTO idempotency_records (${keyColumn}, fingerprint, status, expires_at) VALUES (?, ?, 'processing', ?)`,
            [key, fingerprint, Date.now() + ttlMs]
          );
        } else {
          await this.db.unsafe(
            `INSERT INTO idempotency_records (${keyColumn}, fingerprint, status, expires_at) VALUES ($1, $2, 'processing', $3)`,
            [key, fingerprint, Date.now() + ttlMs]
          );
        }
      }
    } catch (error) {
      const isDuplicateKey =
        error?.code === "SQLITE_CONSTRAINT_PRIMARYKEY" ||
        error?.code === "23505" ||
        error?.errno === "23505" ||
        error?.errno === 1062 ||
        (typeof error?.message === "string" &&
          (error.message.includes("UNIQUE constraint failed") ||
            error.message.includes("Duplicate entry") ||
            error.message.includes("duplicate key value violates")));
      if (isDuplicateKey) {
        throw new IdempotencyKeyExistsError(
          `Idempotency key already exists: ${key}`,
          { cause: error }
        );
      }
      throw error;
    }
  }

  /**
   * Mark a request as complete with its response
   * @param {string} key - The request key
   * @param {{status: number, headers: Record<string, string>, body: string}} response - The response object
   * @returns {Promise<void>}
   * @throws {Error} If no record found for key
   */
  async complete(key, response) {
    await this.ensureSchema();

    if (this.isSqlite) {
      const result = this.db
        .prepare(
          `
        UPDATE idempotency_records
        SET status = 'complete',
            response_status = ?,
            response_headers = ?,
            response_body = ?
        WHERE key = ?
      `
        )
        .run(
          response.status,
          JSON.stringify(response.headers),
          response.body,
          key
        );

      if (result.changes === 0) {
        throw new Error(`No record found for key: ${key}`);
      }
    } else {
      const keyColumn = this.isMySQL ? "`key`" : '"key"';

      let result;
      if (this.isMySQL) {
        result = await this.db.unsafe(
          `UPDATE idempotency_records SET status = 'complete', response_status = ?, response_headers = ?, response_body = ? WHERE ${keyColumn} = ?`,
          [
            response.status,
            JSON.stringify(response.headers),
            response.body,
            key
          ]
        );
      } else {
        result = await this.db.unsafe(
          `UPDATE idempotency_records SET status = 'complete', response_status = $1, response_headers = $2, response_body = $3 WHERE ${keyColumn} = $4`,
          [
            response.status,
            JSON.stringify(response.headers),
            response.body,
            key
          ]
        );
      }

      if (result.changes === 0) {
        throw new Error(`No record found for key: ${key}`);
      }
    }
  }
}
