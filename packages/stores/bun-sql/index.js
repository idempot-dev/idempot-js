/**
 * @typedef {import("@idempot/core").IdempotencyClaimLostError} IdempotencyClaimLostError
 * @typedef {import("@idempot/core").IdempotencyRecord} IdempotencyRecord
 * @typedef {import("@idempot/core").IdempotencyStore} IdempotencyStore
 * @typedef {import("@idempot/core").LookupResult} LookupResult
 * @typedef {import("@idempot/core").StoredResponse} StoredResponse
 */

// @ts-nocheck - bun:sqlite and bun:sql are only available in Bun runtime
/* global require -- Bun supplies it in ES modules */
import { Database } from "bun:sqlite";
import {
  claimLostError,
  createClaim,
  missingRecordError
} from "@idempot/core/store-claim";
import {
  MYSQL_LOCK_ERRORS,
  POSTGRES_LOCK_NOT_AVAILABLE,
  SQLITE_SCHEMA,
  toClaimError
} from "@idempot/core/sql-store";
import { CONNECT_TIMEOUT_MS, StoreSetup } from "@idempot/core/store-setup";
import { mysql } from "./mysql.js";
import { postgres } from "./postgres.js";
import { sqlite } from "./sqlite.js";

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

// bun:sqlite is synchronous, so the wait for a lock blocks the event loop, and
// the waits of concurrent operations add up. With this value, the three attempts
// of a single lookup and the delays between them take approximately the default
// store timeout of the middlewares (500 ms).
const SQLITE_BUSY_TIMEOUT_MS = 100;

const LOCK_ERRORS = [...MYSQL_LOCK_ERRORS, POSTGRES_LOCK_NOT_AVAILABLE];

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

  /**
   * The statements of the database type. `lookup`, `claim` and `saveResponse`
   * take `this.db`. SQLite has no `prepareTable`.
   */
  #database;

  #setup = new StoreSetup(LOCK_ERRORS);

  /**
   * The responses that `complete` tries to save now.
   * @type {Set<Promise<void>>}
   */
  #pendingSaves = new Set();

  /**
   * @param {string} connectionString - Database connection string or path
   * @param {BunSqlIdempotencyStoreOptions} [options]
   */
  constructor(connectionString, options = {}) {
    this.isSqlite = this.isSqliteConnection(connectionString);
    this.isMySQL = this.isMySqlConnection(connectionString);
    this.isPostgres = this.isPostgresConnection(connectionString);
    this.#database = this.isSqlite ? sqlite : this.isMySQL ? mysql : postgres;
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
    return this.#setup.ready(() =>
      this.#database.prepareTable(
        (work) => this.#onSetupConnection(work),
        () => this.#setup.closed
      )
    );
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
   * Close the database connection. On SQLite, if `complete` waits for a lock,
   * this method first waits until the response is saved or lost.
   * @returns {Promise<void>}
   */
  async close() {
    if (this.isSqlite) {
      // Without pending saves, close at once: an application can call this
      // method and then stop the process without a wait.
      // A new save can start during the wait.
      while (this.#pendingSaves.size > 0) {
        await Promise.allSettled(this.#pendingSaves);
      }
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
    return this.#database.lookup(this.db, key, fingerprint, Date.now());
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
    const claim = createClaim(now, ttlMs, lock);

    // A claim takes over an expired record, so a same-key retry after expiry
    // succeeds even when the purge batch has not reached the row yet. The
    // expiry predicate matches the lookup guard exactly, so every row lookup
    // hides is reclaimable.
    try {
      await this.#database.claim(
        this.db,
        key,
        fingerprint,
        claim.expiresAt,
        now
      );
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
    const save = this.#save(key, response, claimed);
    this.#pendingSaves.add(save);
    try {
      await save;
    } finally {
      this.#pendingSaves.delete(save);
    }
  }

  /**
   * @param {string} key
   * @param {StoredResponse} response
   * @param {{claim: any, ttlMs: number}} [claimed]
   * @returns {Promise<void>}
   */
  async #save(key, response, claimed) {
    await this.#ready();
    const expiresAt = claimed ? Date.now() + claimed.ttlMs : null;
    const saved = await this.#database.saveResponse(this.db, key, response, {
      expiresAt,
      claimedAt: claimed?.claim.expiresAt ?? null
    });
    if (!saved) {
      throw claimed ? claimLostError(key) : missingRecordError(key);
    }
  }
}
