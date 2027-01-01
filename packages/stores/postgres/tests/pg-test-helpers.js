import sinon from "sinon";

/**
 * All statements that the store sends to the pool, except the CREATE commands.
 * The fake compares the full text, because it does not read the SQL: it has its
 * own code for the effect of each statement. If you change a statement here,
 * also change that code.
 */
export const SQL = {
  PURGE_LOOKUP:
    'WITH cleanup AS ( DELETE FROM "public".idempotency_records WHERE key = ANY(ARRAY( SELECT key FROM "public".idempotency_records WHERE expires_at <= $1 ORDER BY expires_at LIMIT 10 FOR UPDATE SKIP LOCKED )) AND expires_at + 0 <= $1 ) SELECT * FROM "public".idempotency_records WHERE (key = $2 AND expires_at > $1) OR (fingerprint = $3 AND expires_at > $1)',
  INSERT:
    "INSERT INTO \"public\".idempotency_records (key, fingerprint, status, expires_at) VALUES ($1, $2, 'processing', $3)",
  RECLAIM:
    "UPDATE \"public\".idempotency_records SET fingerprint = $2, status = 'processing', expires_at = $3, response_status = NULL, response_headers = NULL, response_body = NULL WHERE key = $1 AND expires_at <= $4",
  COMPLETE:
    "UPDATE \"public\".idempotency_records SET status = 'complete', response_status = $1, response_headers = $2, response_body = $3, expires_at = COALESCE($5, expires_at) WHERE key = $4 AND expires_at = COALESCE($6, expires_at)",
  FIND_COMPLETION:
    "SELECT 1 FROM \"public\".idempotency_records WHERE key = $1 AND status = 'complete' AND expires_at = $2",
  FIND_OBJECTS:
    "SELECT 'idempotency_records' AS name WHERE to_regclass($1) IS NOT NULL UNION ALL SELECT relname::text FROM pg_index JOIN pg_class ON oid = indexrelid WHERE indrelid = to_regclass($1)",
  FIND_MISSING_PRIVILEGE:
    "SELECT 1 WHERE NOT has_any_column_privilege($1, 'SELECT')"
};

/** One full command, in which each quote of the SQL is doubled. */
const SETUP_COMMAND = /^DO 'BEGIN(?:[^']|'')*END'$/;

/**
 * Creates an in-memory store that simulates PostgreSQL table operations
 * @returns {Map<string, any>}
 */
function createInMemoryStore() {
  return new Map();
}

/**
 * Find the name of a statement. The line breaks in it do not matter.
 * @param {string} sql
 * @param {string} schema - the schema that the statement must use
 * @returns {string} the name in `SQL`, or CREATE for a command of the setup
 * @throws {Error} if the store does not send such a statement
 */
function parseSql(sql, schema) {
  // Most of the text comes from core. The integration tests run it.
  if (SETUP_COMMAND.test(sql)) {
    return "CREATE";
  }
  const statement = sql.replace(/ *\n */g, " ");
  const known = Object.entries(SQL).find(
    ([, text]) => text.replaceAll('"public"', `"${schema}"`) === statement
  );
  if (!known) {
    throw new Error(`The fake pool does not know this statement: ${statement}`);
  }
  return known[0];
}

/**
 * Creates a fake PostgreSQL pool for unit testing using sinon fakes
 * Uses an in-memory Map to simulate database operations
 *
 * @param {string} [schema] - the schema of the store
 * @returns {object} Fake PostgreSQL pool with sinon spies
 */
export function createFakePgPool(schema = "public") {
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
      switch (parseSql(sql, schema)) {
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

        case "COMPLETE": {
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

        // The table does not exist, and the user has all privileges.
        default:
          return { rows: [], rowCount: 0 };
      }
    }),

    end: sinon.fake.resolves(undefined)
  };

  return pool;
}
