import sinon from "sinon";

/**
 * Matches the store's guarded OR lookup only when the expiry predicate sits
 * inside BOTH arms. A whole-statement substring test (`EXPIRES_AT > ?`)
 * would accept a statement that dropped the guard from one arm, emulate it
 * with the guard applied to both arms, and let the leak this PR fixes pass
 * silently.
 * @type {RegExp}
 */
const GUARDED_OR_LOOKUP =
  /\(\s*`?KEY`?\s*=\s*\?\s+AND\s+EXPIRES_AT\s*>\s*\?\s*\)\s*OR\s*\(\s*FINGERPRINT\s*=\s*\?\s+AND\s+EXPIRES_AT\s*>\s*\?\s*\)/i;

/**
 * The statement that reads the keys to purge. Its last LIMIT is the size of the
 * batch, so the fake returns no more keys than the real statement does.
 * @type {RegExp}
 */
const EXPIRED_KEYS =
  /^SELECT `key` FROM \(SELECT .* LIMIT \d+\) AS expired ORDER BY RAND\(\) LIMIT (\d+)/;

/**
 * @param {Map<string, any>} store
 * @param {any[]} params - key, now, fingerprint, now
 * @returns {any[]}
 */
function findRecords(store, [key, now, fingerprint]) {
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
 * Parses SQL to extract the operation type
 * @param {string} sql
 * @returns {{operation: string, table: string}|null}
 */
function parseSql(sql) {
  const normalized = sql.trim().toUpperCase();
  if (normalized.startsWith("INSERT")) {
    return { operation: "INSERT", table: "idempotency_records" };
  }
  if (normalized.startsWith("UPDATE")) {
    if (normalized.includes("RESPONSE_STATUS = NULL")) {
      return { operation: "RECLAIM", table: "idempotency_records" };
    }
    return { operation: "UPDATE", table: "idempotency_records" };
  }
  if (normalized.startsWith("DELETE") && normalized.includes("EXPIRES_AT")) {
    return { operation: "DELETE_EXPIRED", table: "idempotency_records" };
  }
  if (EXPIRED_KEYS.test(sql)) {
    return { operation: "SELECT_EXPIRED", table: "idempotency_records" };
  }
  if (normalized.startsWith("SELECT")) {
    return { operation: "SELECT", table: "idempotency_records" };
  }
  return null;
}

/**
 * Creates a fake MySQL pool for unit testing using sinon
 * Uses an in-memory Map to simulate database operations
 *
 * @returns {object} Fake MySQL pool with sinon spies
 */
export function createFakeMysqlPool() {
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
      const parsed = parseSql(sql);

      if (!parsed) {
        return [[], []];
      }

      if (parsed.operation === "SELECT_EXPIRED") {
        const [now, ...lookupParams] = params;
        // The real statement takes keys at random. The fake takes the oldest,
        // so that a test can know which records stay.
        const expired = [...store.values()]
          .filter((record) => record.expires_at <= now)
          .sort((a, b) => a.expires_at - b.expires_at)
          .slice(0, Number(EXPIRED_KEYS.exec(sql)?.[1]))
          .map(({ key }) => ({ key }));
        if (!sql.includes(";")) {
          return [expired, []];
        }
        // Guard drift: the fake refuses to emulate a lookup without the expiry
        // guard so store tests fail loudly.
        const rows = GUARDED_OR_LOOKUP.test(sql)
          ? findRecords(store, lookupParams)
          : [];
        return [[expired, rows], []];
      }

      if (parsed.operation === "DELETE_EXPIRED") {
        const [keys, now] = params;
        const purgeable = keys.filter(
          (key) => store.get(key)?.expires_at <= now
        );
        for (const key of purgeable) {
          store.delete(key);
        }
        return [{ affectedRows: purgeable.length }, []];
      }

      if (parsed.operation === "INSERT") {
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

      if (parsed.operation === "RECLAIM") {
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

      if (parsed.operation === "UPDATE") {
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

      if (parsed.operation === "SELECT") {
        if (GUARDED_OR_LOOKUP.test(sql)) {
          // Guarded lookup: params are key, now, fingerprint, now. The
          // classification above anchors the expiry guard in each OR arm,
          // so guard drift never reaches this branch and store tests fail
          // loudly instead of passing on drifted SQL.
          return [findRecords(store, params), []];
        }
      }

      return [[], []];
    }),

    end: sinon.fake.resolves(undefined)
  };

  return pool;
}
