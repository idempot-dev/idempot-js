import sinon from "sinon";

/**
 * All statements that the store sends to the pool. The fake compares the full
 * text, because it does not read the SQL: it has its own code for the effect of
 * each statement. If you change a statement here, also change that code.
 */
export const SQL = {
  INSERT:
    "INSERT INTO `idempotency_records` (`key`, fingerprint, status, expires_at) VALUES (?, ?, 'processing', ?)",
  RECLAIM:
    "UPDATE `idempotency_records` SET fingerprint = ?, status = 'processing', expires_at = ?, response_status = NULL, response_headers = NULL, response_body = NULL WHERE `key` = ? AND expires_at <= ?",
  COMPLETE:
    "UPDATE `idempotency_records` SET status = 'complete', response_status = ?, response_headers = ?, response_body = ?, expires_at = COALESCE(?, expires_at) WHERE `key` = ? AND expires_at = COALESCE(?, expires_at)",
  PURGE:
    "DELETE records FROM (SELECT `key` FROM `idempotency_records` FORCE INDEX (PRIMARY) WHERE `key` IN (?) AND expires_at <= ? LIMIT 10 FOR UPDATE /*!80001 SKIP LOCKED */ /*M!100600 SKIP LOCKED */) AS expired STRAIGHT_JOIN `idempotency_records` AS records FORCE INDEX (PRIMARY) ON records.`key` = expired.`key`",
  EXPIRED_KEYS:
    "SELECT `key` FROM (SELECT `key` FROM `idempotency_records` WHERE expires_at <= ? LIMIT 100) AS expired ORDER BY RAND() LIMIT 10",
  LOOKUP:
    "SELECT * FROM `idempotency_records` WHERE (`key` = ? OR fingerprint = ?) AND expires_at > ?"
};

/**
 * @param {Map<string, any>} store
 * @param {any[]} params - key, fingerprint, now
 * @returns {any[]}
 */
function findRecords(store, [key, fingerprint, now]) {
  return [...store.values()].filter(
    (record) =>
      record.expires_at > now &&
      (record.key === key || record.fingerprint === fingerprint)
  );
}

/**
 * Creates an in-memory store that simulates MySQL table operations
 * @returns {Map<string, any>}
 */
function createInMemoryStore() {
  return new Map();
}

/**
 * Split a query into the statements that the store sends.
 * @param {string} sql
 * @param {string} tableName - the table that each statement must use
 * @returns {string[]} the names of the statements in `SQL`
 * @throws {Error} if the store does not send such a statement
 */
function parseSql(sql, tableName) {
  return sql.split("; ").map((statement) => {
    const known = Object.entries(SQL).find(
      ([, text]) =>
        text.replaceAll("idempotency_records", tableName) === statement
    );
    if (!known) {
      throw new Error(
        `The fake pool does not know this statement: ${statement}`
      );
    }
    return known[0];
  });
}

/**
 * Creates a fake MySQL pool for unit testing using sinon
 * Uses an in-memory Map to simulate database operations
 *
 * @param {string} [tableName] - the table of the store, with doubled backticks
 * @returns {object} Fake MySQL pool with sinon spies
 */
export function createFakeMysqlPool(tableName = "idempotency_records") {
  const store = createInMemoryStore();

  // The connection of the setup. By default, the table exists.
  const connection = {
    query: sinon.fake(async (sql) =>
      sql.startsWith("SHOW INDEX")
        ? [
            [
              { Column_name: "key", Seq_in_index: 1 },
              { Column_name: "fingerprint", Seq_in_index: 1 },
              { Column_name: "expires_at", Seq_in_index: 1 }
            ],
            []
          ]
        : [{}, undefined]
    ),
    release: sinon.fake(),
    destroy: sinon.fake()
  };

  const pool = {
    __store: store,
    __connection: connection,
    getConnection: sinon.fake(async () => connection),
    /**
     * Optional injected error thrown by INSERT operations.
     * @type {Error | null}
     */
    __insertError: null,

    query: sinon.fake(async (sql, params = []) => {
      if (pool.end.called) {
        throw new Error("The pool is closed");
      }
      const [operation, second] = parseSql(sql, tableName);

      if (operation === "EXPIRED_KEYS") {
        const [now, ...lookupParams] = params;
        // The real statement takes keys at random. The fake takes the oldest,
        // so that a test can know which records stay.
        const expired = [...store.values()]
          .filter((record) => record.expires_at <= now)
          .sort((a, b) => a.expires_at - b.expires_at)
          .slice(0, 10)
          .map(({ key }) => ({ key }));
        if (!second) {
          return [expired, []];
        }
        return [[expired, findRecords(store, lookupParams)], []];
      }

      if (operation === "PURGE") {
        const [keys, now] = params;
        const purgeable = keys.filter(
          (key) => store.get(key)?.expires_at <= now
        );
        for (const key of purgeable) {
          store.delete(key);
        }
        return [{ affectedRows: purgeable.length }, []];
      }

      if (operation === "INSERT") {
        if (pool.__insertError) {
          const injected = pool.__insertError;
          pool.__insertError = null;
          throw injected;
        }
        const [key, fingerprint, expiresAt] = params;
        if (store.has(key)) {
          const error = new Error(`Duplicate entry '${key}' for key 'PRIMARY'`);
          error.code = "ER_DUP_ENTRY";
          throw error;
        }
        store.set(key, {
          key,
          fingerprint,
          status: "processing",
          expires_at: expiresAt,
          response_status: null,
          response_headers: null,
          response_body: null
        });
        return [{ affectedRows: 1 }, []];
      }

      if (operation === "RECLAIM") {
        // Emulate the conditional reclaim: the row is overwritten only when
        // it is expired, exactly like the SQL's expires_at guard.
        const [fingerprint, expiresAt, key, now] = params;
        const record = store.get(key);
        if (record && record.expires_at <= now) {
          store.set(key, {
            key,
            fingerprint,
            status: "processing",
            expires_at: expiresAt,
            response_status: null,
            response_headers: null,
            response_body: null
          });
          return [{ affectedRows: 1 }, []];
        }
        return [{ affectedRows: 0 }, []];
      }

      if (operation === "COMPLETE") {
        const [
          responseStatus,
          responseHeaders,
          responseBody,
          expiresAt,
          key,
          claimedAt
        ] = params;
        const record = store.get(key);
        if (record && record.expires_at === (claimedAt ?? record.expires_at)) {
          store.set(key, {
            ...record,
            expires_at: expiresAt ?? record.expires_at,
            status: "complete",
            response_status: responseStatus,
            response_headers: responseHeaders,
            response_body: responseBody
          });
          return [{ affectedRows: 1 }, []];
        }
        return [{ affectedRows: 0 }, []];
      }

      return [findRecords(store, params), []];
    }),

    end: sinon.fake.resolves(undefined)
  };

  return pool;
}
