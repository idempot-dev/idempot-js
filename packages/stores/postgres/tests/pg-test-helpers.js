import sinon from "sinon";

/**
 * Creates an in-memory store that simulates PostgreSQL table operations
 * @returns {Map<string, any>}
 */
function createInMemoryStore() {
  return new Map();
}

/**
 * Parses SQL to extract the operation type. The store's lookup statement
 * is recognized by its exact shape (the guarded OR-SELECT inside a
 * data-modifying CTE), so a future edit that drops the expiry guard or
 * reshuffles parameter order fails the unit tests loudly instead of
 * silently passing on drifted SQL.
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
  if (
    normalized.startsWith("WITH") &&
    normalized.includes("EXPIRES_AT <= $1") &&
    normalized.includes("ORDER BY EXPIRES_AT") &&
    normalized.includes("LIMIT 10") &&
    normalized.includes("KEY = $2 AND EXPIRES_AT > $1") &&
    normalized.includes("FINGERPRINT = $3 AND EXPIRES_AT > $1")
  ) {
    return { operation: "PURGE_LOOKUP", table: "idempotency_records" };
  }
  if (
    normalized.startsWith("SELECT 1") &&
    normalized.includes("KEY = $1 AND STATUS = 'COMPLETE' AND EXPIRES_AT = $2")
  ) {
    return { operation: "FIND_COMPLETION", table: "idempotency_records" };
  }
  if (normalized.startsWith("CREATE")) {
    return { operation: "CREATE", table: null };
  }
  return null;
}

/**
 * Creates a fake PostgreSQL pool for unit testing using sinon fakes
 * Uses an in-memory Map to simulate database operations
 *
 * @returns {object} Fake PostgreSQL pool with sinon spies
 */
export function createFakePgPool() {
  const store = createInMemoryStore();

  const pool = {
    __store: store,
    /**
     * Optional injected error thrown by INSERT operations.
     * @type {Error | null}
     */
    __insertError: null,

    query: sinon.fake(async (statement, params = []) => {
      if (pool.end.called) {
        throw new Error("The pool is closed");
      }
      const sql = statement.text ?? statement;
      const parsed = parseSql(sql);

      switch (parsed?.operation) {
        case "CREATE": {
          return { rows: [], rowCount: 0 };
        }

        case "PURGE_LOOKUP": {
          // Emulate the real statement: the data-modifying CTE purges up
          // to 10 expired rows, oldest first, then the guarded OR-SELECT
          // returns matching non-expired rows.
          const [now, key, fingerprint] = params;
          const expired = [];
          for (const [k, record] of store) {
            if (record.expires_at <= now) {
              expired.push([k, record]);
            }
          }
          expired.sort((a, b) => a[1].expires_at - b[1].expires_at);
          for (const [k] of expired.slice(0, 10)) {
            store.delete(k);
          }
          const rows = [];
          for (const record of store.values()) {
            if (
              record.expires_at > now &&
              (record.key === key || record.fingerprint === fingerprint)
            ) {
              rows.push(record);
            }
          }
          return { rows, rowCount: rows.length };
        }

        case "INSERT": {
          if (pool.__insertError) {
            const injected = pool.__insertError;
            pool.__insertError = null;
            throw injected;
          }
          const [key, fingerprint, expiresAt] = params;
          if (store.has(key)) {
            const error = new Error(
              `duplicate key value violates unique constraint "idempotency_records_pkey"`
            );
            error.code = "23505";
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
          return { rows: [], rowCount: 1 };
        }

        case "RECLAIM": {
          // Emulate the conditional reclaim: the row is overwritten only
          // when it is expired, exactly like the SQL's expires_at guard.
          const [key, fingerprint, expiresAt, now] = params;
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
            return { rows: [], rowCount: 1 };
          }
          return { rows: [], rowCount: 0 };
        }

        case "UPDATE": {
          const [
            responseStatus,
            responseHeaders,
            responseBody,
            key,
            expiresAt,
            claimedAt
          ] = params;
          const record = store.get(key);
          if (
            record &&
            record.expires_at === (claimedAt ?? record.expires_at)
          ) {
            store.set(key, {
              ...record,
              expires_at: expiresAt ?? record.expires_at,
              status: "complete",
              response_status: responseStatus,
              response_headers: responseHeaders,
              response_body: responseBody
            });
            return { rows: [], rowCount: 1 };
          }
          return { rows: [], rowCount: 0 };
        }

        case "FIND_COMPLETION": {
          const [key, expiresAt] = params;
          const record = store.get(key);
          const found =
            record?.status === "complete" && record.expires_at === expiresAt;
          return { rows: found ? [{}] : [], rowCount: Number(found) };
        }

        default:
          return { rows: [], rowCount: 0 };
      }
    }),

    end: sinon.fake.resolves(undefined)
  };

  return pool;
}
