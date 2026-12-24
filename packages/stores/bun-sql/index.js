/**
 * @typedef {import("@idempot/core").IdempotencyRecord} IdempotencyRecord
 * @typedef {import("@idempot/core").IdempotencyStore} IdempotencyStore
 */

// @ts-nocheck - bun:sqlite and bun:sql are only available in Bun runtime
import { Database } from "bun:sqlite";
import { IdempotencyKeyExistsError } from "@idempot/core";

// Bun opens a string without the slashes, such as mysql:3306/app, as PostgreSQL.
const POSTGRES_SCHEME = /^\s*postgres(ql)?:\/\//i;
const MYSQL_SCHEME = /^\s*(mysql2?|mariadb):\/\//i;
const SERVER_ADDRESS = /^(?!\s*(sqlite|file):)[^/]*@/i;

const SETUP_TIMEOUT_MS = 5000;

// Shorter than the setup, so that attempts without a reply leave the pool first.
const CONNECT_TIMEOUT_SECONDS = 4;
const CONNECT_TIMEOUT_OPTIONS = [
  "connectionTimeout",
  "connection_timeout",
  "connectTimeout",
  "connect_timeout"
];

const INDEXED_COLUMNS = ["fingerprint", "expires_at"];

// The wait for the lock of an index blocks the writes of all instances, so keep
// it well below the default store timeout of the middlewares (500 ms). Without
// a limit, a blocked statement stays on the server after its connection closes.
const POSTGRES_LOCK_LIMIT = "SET LOCAL lock_timeout = '100ms'; ";

const ER_NO_SUCH_TABLE = 1146;
// ER_LOCK_WAIT_TIMEOUT and ER_LOCK_DEADLOCK of MySQL, and lock_not_available of
// PostgreSQL
const LOCK_ERRORS = [1205, 1213, "55P03"];

/**
 * @param {string[]} indexes - names of the PostgreSQL indexes that exist
 * @returns {string[]} the names of the missing indexes
 */
function missingFrom(indexes) {
  return INDEXED_COLUMNS.map((column) => `idx_${column}`).filter(
    (name) => !indexes.includes(name)
  );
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

  /** @type {Promise<void> | undefined} */
  #setup;

  /** @type {((error: Error) => void) | undefined} */
  #endSetup;

  /** @type {string | undefined} */
  #loggedCause;

  #closed = false;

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
      : { ...options, connectionTimeout: CONNECT_TIMEOUT_SECONDS };

    if (this.isSqlite) {
      if (SERVER_ADDRESS.test(connectionString)) {
        // Do not log the string, because it can contain a password.
        console.error(
          "The idempotency store uses a SQLite file, but the connection string looks like a server address. A server address needs a scheme, for example postgres:// or mysql://"
        );
      }
      const sqlitePath = this.normalizeSqlitePath(connectionString);
      this.db = new Database(sqlitePath);
      this.initSchema();
    } else {
      const { SQL } = require("bun");
      this.db = new SQL(
        connectionString || "sqlite://idempotency.db",
        this.#options
      );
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
   * Wait until the table exists. All operations share one setup. After a
   * failure, the next operation starts a new one.
   * @returns {Promise<void> | undefined}
   */
  #ready() {
    if (this.isSqlite) return;
    this.#setup ??= this.#onSetupConnection(
      (connection) =>
        this.isMySQL
          ? this.#prepareMysqlTable(connection)
          : this.#preparePostgresTable(connection),
      { retryLocked: true }
    ).then(
      (missingIndexes) => {
        // Operations do not wait for the indexes.
        if (missingIndexes) this.#createPostgresIndexes(missingIndexes);
      },
      (error) => {
        this.#setup = undefined;
        this.#logFailure(error);
        throw error;
      }
    );
    return this.#setup;
  }

  /**
   * Run statements on a separate connection, for at most 5 seconds, and close
   * the connection.
   * @template T
   * @param {(connection: import("bun").ReservedSQL) => Promise<T>} work
   * @param {{retryLocked?: boolean}} [options] - retryLocked: do the work again
   *   after it waited too long for a lock
   * @returns {Promise<T>}
   */
  #onSetupConnection(work, { retryLocked = false } = {}) {
    return new Promise((resolve, reject) => {
      if (this.#closed) throw new Error("The idempotency store is closed");
      const db = this.openSetupConnection();
      /** @type {import("bun").ReservedSQL | undefined} */
      let connection;
      /** @type {Error | undefined} */
      let lockError;
      let ended = false;

      const close = () => {
        connection?.close({ timeout: 0 }).catch(() => {});
        // This can stay pending, so do not wait for it.
        db.close().catch(() => {});
      };
      /** @param {() => void} settle */
      const end = (settle) => {
        if (ended) return;
        ended = true;
        clearTimeout(timer);
        close();
        settle();
      };
      /** @param {Error} error */
      const fail = (error) => end(() => reject(error));
      const timer = setTimeout(() => {
        const message = `The setup of the idempotency store did not finish in ${SETUP_TIMEOUT_MS} ms`;
        fail(new Error(message, { cause: lockError }));
      }, SETUP_TIMEOUT_MS);
      this.#endSetup = fail;

      const run = async () => {
        connection = await db.reserve();
        if (ended) return close();
        while (!ended) {
          try {
            const result = await work(connection);
            end(() => resolve(result));
          } catch (error) {
            // Usually another instance creates the table now.
            if (!retryLocked || !LOCK_ERRORS.includes(error?.errno))
              throw error;
            lockError = error;
          }
        }
      };
      run().catch(fail);
    });
  }

  /**
   * Log a failed setup, but not the same cause again and again.
   * @param {any} error
   */
  #logFailure(error) {
    const cause = [error.code, error.message, error.cause?.code].join();
    if (this.#closed || cause === this.#loggedCause) return;
    this.#loggedCause = cause;
    console.error("Failed to set up the idempotency table:", error);
  }

  /**
   * @param {import("bun").ReservedSQL} connection
   * @returns {Promise<void>}
   */
  async #prepareMysqlTable(connection) {
    // Without this limit, a blocked statement stays on the server after the
    // connection closes.
    await connection.unsafe("SET SESSION lock_wait_timeout = 1");
    let rows;
    try {
      rows = await connection.unsafe("SHOW INDEX FROM idempotency_records");
    } catch (error) {
      if (error?.errno !== ER_NO_SUCH_TABLE) throw error;
      await connection.unsafe(`
        CREATE TABLE IF NOT EXISTS idempotency_records (
          \`key\` VARCHAR(255) COLLATE utf8mb4_bin PRIMARY KEY,
          fingerprint VARCHAR(255) NOT NULL,
          status VARCHAR(50) NOT NULL,
          response_status INT,
          response_headers TEXT,
          response_body MEDIUMTEXT,
          expires_at BIGINT NOT NULL,
          INDEX idx_fingerprint (fingerprint),
          INDEX idx_expires_at (expires_at)
        ) DEFAULT CHARSET = utf8mb4`);
      return;
    }

    const missing = INDEXED_COLUMNS.filter(
      (column) =>
        !rows.some(
          (row) => row.Column_name === column && Number(row.Seq_in_index) === 1
        )
    );
    // CREATE INDEX can block the table for all instances, so an administrator
    // must choose the time.
    if (missing.length > 0 && !this.#closed) {
      console.error(
        `The idempotency store is slower, because the table idempotency_records has no index on: ${missing.join(", ")}`
      );
    }
  }

  /**
   * @param {import("bun").ReservedSQL} connection
   * @returns {Promise<string[]>} the names of the missing indexes
   */
  async #preparePostgresTable(connection) {
    // The CREATE statements need more privileges, and CREATE INDEX locks the
    // table, also when the index exists.
    const indexes = await this.#postgresIndexes(connection);
    // The primary key is also an index, so no index means no table.
    if (indexes.length === 0) {
      await this.#createPostgresTable(connection);
    }

    return missingFrom(indexes);
  }

  /**
   * Create indexes, each on its own connection with its own limit.
   * @param {string[]} names
   * @returns {Promise<void>} never rejects
   */
  async #createPostgresIndexes(names) {
    let failure;
    for (const name of names) {
      try {
        await this.#onSetupConnection((connection) =>
          connection.unsafe(
            `${POSTGRES_LOCK_LIMIT}CREATE INDEX ${name} ON idempotency_records(${name.replace("idx_", "")})`
          )
        );
      } catch (error) {
        failure = error;
      }
    }
    if (!failure) return;

    try {
      // Another instance can create the indexes at the same time.
      const missing = missingFrom(
        await this.#onSetupConnection((connection) =>
          this.#postgresIndexes(connection)
        )
      );
      if (missing.length > 0 && !this.#closed) {
        console.error(
          `The idempotency store is slower, because indexes are missing: ${missing.join(", ")}`,
          failure
        );
      }
    } catch (error) {
      if (this.#closed) return;
      console.error(
        "Failed to look for the indexes of the idempotency table:",
        error
      );
    }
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
      await connection.unsafe(`${POSTGRES_LOCK_LIMIT}
        CREATE TABLE IF NOT EXISTS idempotency_records (
          key TEXT PRIMARY KEY,
          fingerprint TEXT NOT NULL,
          status TEXT NOT NULL,
          response_status INT,
          response_headers TEXT,
          response_body TEXT,
          expires_at BIGINT NOT NULL
        )`);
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
      this.#closed = true;
      this.#endSetup?.(new Error("The idempotency store is closed"));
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

    // Bun returns a JSON column as an object.
    const headers = row.response_headers || "{}";
    return {
      key: row.key,
      fingerprint: row.fingerprint,
      status: row.status,
      response: row.response_status
        ? {
            status: row.response_status,
            headers:
              typeof headers === "string" ? JSON.parse(headers) : headers,
            body: row.response_body
          }
        : undefined,
      // Bun returns a BIGINT of PostgreSQL and MySQL as text.
      expiresAt: Number(row.expires_at)
    };
  }

  /**
   * Look up an idempotency record by key and fingerprint
   * @param {string} key - The request key
   * @param {string} fingerprint - The request fingerprint
   * @returns {Promise<{byKey: IdempotencyRecord | null, byFingerprint: IdempotencyRecord | null}>}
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
    await this.#ready();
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
      if (writtenRows(reclaimed) > 0) {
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
    await this.#ready();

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

      let found = writtenRows(result) > 0;
      if (!found && this.isMySQL) {
        // The record can exist and already have this response.
        const rows = await this.db.unsafe(
          "SELECT 1 FROM idempotency_records WHERE `key` = ?",
          [key]
        );
        found = rows.length > 0;
      }
      if (!found) {
        throw new Error(`No record found for key: ${key}`);
      }
    }
  }
}
