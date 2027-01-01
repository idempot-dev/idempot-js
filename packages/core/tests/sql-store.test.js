import Database from "better-sqlite3";
import sinon from "sinon";
import { test } from "tap";
import { IdempotencyKeyExistsError } from "@idempot/core";
import {
  MYSQL_LOCK_ERRORS,
  POSTGRES_LOCK_NOT_AVAILABLE,
  SQLITE_BUSY_TIMEOUT_MS,
  SQLITE_SCHEMA,
  SqliteSaves,
  createPostgresIndexes,
  createPostgresTableSql,
  prepareMysqlTable,
  retryOnMysqlDeadlock,
  selectRecords,
  toClaimError,
  toRecord,
  toResponseValues
} from "@idempot/core/sql-store";

const row = {
  key: "key",
  fingerprint: "fp",
  status: "complete",
  response_status: 200,
  response_headers: '{"content-type":"text/plain"}',
  response_body: "ok",
  expires_at: 1766570000000
};

test("toRecord - converts a row", async (t) => {
  t.strictSame(toRecord(row), {
    key: "key",
    fingerprint: "fp",
    status: "complete",
    response: {
      status: 200,
      headers: { "content-type": "text/plain" },
      body: "ok"
    },
    expiresAt: 1766570000000
  });
});

test("toRecord - returns null without a row", async (t) => {
  t.equal(toRecord(undefined), null);
  t.equal(toRecord(null), null);
});

test("toRecord - accepts the headers of a JSON column", async (t) => {
  const headers = { "content-type": "text/plain" };
  t.strictSame(
    toRecord({ ...row, response_headers: headers }).response.headers,
    headers
  );
});

test("toRecord - gives empty headers if the row has none", async (t) => {
  t.strictSame(
    toRecord({ ...row, response_headers: null }).response.headers,
    {}
  );
});

test("toRecord - converts a BIGINT that is text", async (t) => {
  t.equal(
    toRecord({ ...row, expires_at: "1766570000000" }).expiresAt,
    1766570000000
  );
});

test("toRecord - has no response before the request completes", async (t) => {
  const record = toRecord({
    ...row,
    status: "processing",
    response_status: null,
    response_headers: null,
    response_body: null
  });
  t.equal(record.status, "processing");
  t.equal(record.response, undefined);
});

test("toResponseValues - toRecord reverses it", async (t) => {
  const response = {
    status: 201,
    headers: { "content-type": "text/plain" },
    body: "saved"
  };
  const values = toResponseValues(response);
  t.strictSame(values, [201, '{"content-type":"text/plain"}', "saved"]);

  const [response_status, response_headers, response_body] = values;
  t.strictSame(
    toRecord({ ...row, response_status, response_headers, response_body })
      .response,
    response
  );
});

test("selectRecords - finds nothing without rows", async (t) => {
  t.same(selectRecords([], "key", "fp"), { byKey: null, byFingerprint: null });
});

test("selectRecords - uses one record if a row matches both", async (t) => {
  const { byKey, byFingerprint } = selectRecords([row], "key", "fp");
  t.equal(byKey.key, "key");
  t.equal(byFingerprint, byKey);
});

test("selectRecords - finds the key and the fingerprint in different rows", async (t) => {
  const rows = [
    { ...row, key: "key-1", fingerprint: "fp-1" },
    { ...row, key: "key-2", fingerprint: "fp-2" }
  ];
  for (const candidates of [rows, rows.toReversed()]) {
    const { byKey, byFingerprint } = selectRecords(candidates, "key-2", "fp-1");
    t.equal(byKey.key, "key-2");
    t.equal(byFingerprint.key, "key-1");
  }
});

test("selectRecords - finds only the key or only the fingerprint", async (t) => {
  t.match(selectRecords([row], "key", "other"), {
    byKey: { key: "key" },
    byFingerprint: null
  });
  t.match(selectRecords([row], "other", "fp"), {
    byKey: null,
    byFingerprint: { key: "key" }
  });
});

test("selectRecords - uses the first of the rows with the same fingerprint", async (t) => {
  const rows = [
    { ...row, key: "key-1" },
    { ...row, key: "key-2" }
  ];
  const { byKey, byFingerprint } = selectRecords(rows, "key-2", "fp");
  t.equal(byKey.key, "key-2");
  t.equal(byFingerprint.key, "key-1");
});

/**
 * Run prepareMysqlTable with a fake connection and a recorded console.error.
 * @param {object} t
 * @param {() => any[]} showIndex - gives the rows of SHOW INDEX, or throws
 * @param {{closes?: boolean}} [options] - closes: the store closes while
 *   SHOW INDEX runs
 */
async function prepare(t, showIndex, { closes = false } = {}) {
  let closed = false;
  const logged = t.capture(console, "error");
  const statements = [];
  const query = async (sql) => {
    statements.push(sql.trim());
    if (!sql.startsWith("SHOW INDEX")) {
      return [];
    }
    closed = closes;
    return showIndex();
  };
  const error = await prepareMysqlTable(query, {
    tableName: "my_records",
    isClosed: () => closed
  }).catch((error) => error);
  return { statements, error, logs: logged().map(({ args }) => args) };
}

function errorWithErrno(errno) {
  return Object.assign(new Error("failed"), { errno });
}

test("prepareMysqlTable - creates a missing table", async (t) => {
  const { statements, error, logs } = await prepare(t, () => {
    throw errorWithErrno(1146);
  });
  t.equal(error, undefined);
  t.equal(statements.length, 3);
  t.equal(statements[0], "SET SESSION lock_wait_timeout = 1");
  t.equal(statements[1], "SHOW INDEX FROM `my_records`");
  t.match(statements[2], /^CREATE TABLE IF NOT EXISTS `my_records`/);
  t.match(statements[2], "`key` VARCHAR(255) COLLATE utf8mb4_bin PRIMARY KEY");
  t.match(statements[2], "response_body MEDIUMTEXT");
  t.match(statements[2], "INDEX idx_fingerprint (fingerprint)");
  t.match(statements[2], "INDEX idx_expires_at (expires_at)");
  t.match(statements[2], "DEFAULT CHARSET = utf8mb4");
  t.same(logs, []);
});

test("prepareMysqlTable - gives another error to the caller", async (t) => {
  const denied = errorWithErrno(1142);
  const { statements, error } = await prepare(t, () => {
    throw denied;
  });
  t.equal(error, denied);
  t.equal(statements.length, 2);
});

test("prepareMysqlTable - gives a rejection without an error to the caller", async (t) => {
  const { statements, error } = await prepare(t, () => Promise.reject(null));
  t.equal(error, null);
  t.equal(statements.length, 2);
});

for (const first of [1, "1"]) {
  test(`prepareMysqlTable - accepts complete indexes with the position ${JSON.stringify(first)}`, async (t) => {
    const { statements, logs } = await prepare(t, () => [
      { Column_name: "fingerprint", Seq_in_index: first },
      { Column_name: "expires_at", Seq_in_index: first }
    ]);
    t.equal(statements.length, 2);
    t.same(logs, []);
  });
}

test("prepareMysqlTable - logs the columns that are not first in an index", async (t) => {
  const indexes = () => [
    { Column_name: "key", Seq_in_index: 1 },
    { Column_name: "fingerprint", Seq_in_index: 2 }
  ];
  const { statements, logs } = await prepare(t, indexes);
  t.equal(statements.length, 2, "does not change the table");
  t.same(logs, [
    [
      "The idempotency store is slower, because the table my_records has no index on: fingerprint, expires_at"
    ]
  ]);

  t.same(
    (await prepare(t, indexes, { closes: true })).logs,
    [],
    "not after close"
  );
});

test("createPostgresTableSql - uses the name as it is", async (t) => {
  const sql = createPostgresTableSql('"my schema".idempotency_records');
  t.match(
    sql,
    /^CREATE TABLE IF NOT EXISTS "my schema"\.idempotency_records \(/
  );
  t.match(sql, "key TEXT PRIMARY KEY");
  t.match(sql, "CHECK (status IN ('processing', 'complete'))");
  t.match(sql, "expires_at BIGINT NOT NULL");
});

/**
 * Run createPostgresIndexes on a table without indexes.
 * @param {import("tap").Test} t
 * @param {Object} [options] - replace the options of createPostgresIndexes
 * @param {string[]} [existing]
 */
async function createIndexes(t, options, existing = []) {
  const logged = t.capture(console, "error");
  const statements = [];
  await createPostgresIndexes(existing, {
    table: '"app".idempotency_records',
    create: async (statement) => {
      statements.push(statement);
    },
    findIndexes: async () => [],
    isClosed: () => false,
    ...options
  });
  return { statements, logs: logged().map(({ args }) => args) };
}

const rejectWith = (message) => async () => {
  throw Object.assign(new Error(message), { client: { password: "secret" } });
};

test("createPostgresIndexes - creates only the missing indexes", async (t) => {
  const fingerprint =
    'CREATE INDEX idx_fingerprint ON "app".idempotency_records(fingerprint)';
  const expiresAt =
    'CREATE INDEX idx_expires_at ON "app".idempotency_records(expires_at)';

  t.same(await createIndexes(t), {
    statements: [fingerprint, expiresAt],
    logs: []
  });
  const { statements } = await createIndexes(t, {}, [
    "idempotency_records_pkey",
    "idx_fingerprint"
  ]);
  t.same(statements, [expiresAt]);
});

test("createPostgresIndexes - limits the wait of each statement for its lock", async (t) => {
  const limits = [];
  await createIndexes(t, {
    create: async (_statement, lockTimeoutMs) => {
      limits.push(lockTimeoutMs);
    }
  });
  t.same(limits, [100, 100]);
});

test("createPostgresIndexes - logs the indexes that are still missing", async (t) => {
  const attempts = [];
  const { logs } = await createIndexes(t, {
    create: async (statement) => {
      attempts.push(statement);
      await rejectWith("lock timeout")();
    },
    findIndexes: async () => ["idx_expires_at"]
  });

  t.equal(attempts.length, 2, "tries each index one time");
  t.equal(logs.length, 1);
  const [message, error] = logs[0];
  t.equal(
    message,
    "The idempotency store is slower, because indexes are missing: idx_fingerprint"
  );
  t.equal(error.message, "lock timeout");
  t.equal(error.client, undefined);
});

test("createPostgresIndexes - logs the names of all missing indexes", async (t) => {
  const { logs } = await createIndexes(t, {
    create: rejectWith("lock timeout")
  });
  t.same(
    logs.map(([message]) => message),
    [
      "The idempotency store is slower, because indexes are missing: idx_fingerprint, idx_expires_at"
    ]
  );
});

test("createPostgresIndexes - logs nothing if another instance created the indexes", async (t) => {
  const { logs } = await createIndexes(t, {
    create: rejectWith("already exists"),
    findIndexes: async () => ["idx_fingerprint", "idx_expires_at"]
  });
  t.same(logs, []);
});

test("createPostgresIndexes - logs the cause if it cannot look for the indexes", async (t) => {
  const { logs } = await createIndexes(t, {
    create: rejectWith("lock timeout"),
    findIndexes: rejectWith("connection lost")
  });

  t.equal(logs.length, 1);
  const [message, error] = logs[0];
  t.equal(message, "Failed to look for the indexes of the idempotency table:");
  t.equal(error.message, "connection lost");
  t.equal(error.client, undefined);
});

for (const [name, findIndexes] of [
  ["a missing index", async () => []],
  ["a failed look for the indexes", rejectWith("connection lost")]
]) {
  test(`createPostgresIndexes - does not log ${name} after close`, async (t) => {
    const { logs } = await createIndexes(t, {
      create: rejectWith("connection lost"),
      findIndexes,
      isClosed: () => true
    });
    t.same(logs, []);
  });
}

test("SQLITE_SCHEMA - creates the table and its indexes one time", async (t) => {
  const db = new Database(":memory:");
  t.teardown(() => db.close());
  db.exec(SQLITE_SCHEMA);
  db.exec(SQLITE_SCHEMA);

  t.same(
    db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx%' ORDER BY name"
      )
      .pluck()
      .all(),
    ["idx_expires_at", "idx_fingerprint"]
  );
  const insert = db.prepare(
    "INSERT INTO idempotency_records (key, fingerprint, status, expires_at) VALUES (?, 'fp', ?, 0)"
  );
  insert.run("key", "processing");
  t.throws(() => insert.run("key", "processing"), {
    code: "SQLITE_CONSTRAINT_PRIMARYKEY"
  });
  t.throws(() => insert.run("other", "unknown"), {
    code: "SQLITE_CONSTRAINT_CHECK"
  });
});

test("the lock errors have the codes of the databases", async (t) => {
  t.same(MYSQL_LOCK_ERRORS, [1205, 1213]);
  t.equal(POSTGRES_LOCK_NOT_AVAILABLE, "55P03");
});

for (const error of [
  { code: "SQLITE_CONSTRAINT_PRIMARYKEY" },
  { code: "ER_DUP_ENTRY" },
  { code: "ERR_MYSQL_SERVER_ERROR", errno: 1062 },
  { code: "23505" },
  { code: "ERR_POSTGRES_SERVER_ERROR", errno: "23505" },
  new Error("UNIQUE constraint failed: idempotency_records.key"),
  new Error("Duplicate entry 'key' for key 'PRIMARY'"),
  new Error('duplicate key value violates unique constraint "x"')
]) {
  test(`toClaimError - the key exists after ${error.message ?? JSON.stringify(error)}`, async (t) => {
    const claimError = toClaimError(error, "key-1");
    t.ok(claimError instanceof IdempotencyKeyExistsError);
    t.equal(claimError.message, "Idempotency key already exists: key-1");
    t.equal(claimError.cause, error);
  });
}

test("toClaimError - gives another error back", async (t) => {
  for (const error of [
    Object.assign(new Error("NOT NULL constraint failed"), {
      code: "SQLITE_CONSTRAINT_NOTNULL"
    }),
    errorWithErrno(1205),
    new Error("connection refused"),
    "text",
    null,
    undefined
  ]) {
    t.equal(toClaimError(error, "key-1"), error);
  }
});

test("retryOnMysqlDeadlock - gives the result of the first run that succeeds", async (t) => {
  for (const deadlocks of [0, 1, 2]) {
    let runs = 0;
    const result = await retryOnMysqlDeadlock(async () => {
      if (runs++ < deadlocks) {
        throw errorWithErrno(1213);
      }
      return "result";
    });
    t.equal(result, "result");
    t.equal(runs, deadlocks + 1);
  }
});

test("retryOnMysqlDeadlock - gives the last error after three deadlocks", async (t) => {
  /** @type {Error[]} */
  const errors = [];
  const caught = await retryOnMysqlDeadlock(async () => {
    errors.push(errorWithErrno(1213));
    throw errors.at(-1);
  }).catch((error) => error);
  t.equal(errors.length, 3);
  t.equal(caught, errors[2]);
});

test("retryOnMysqlDeadlock - runs only once after another error", async (t) => {
  for (const error of [errorWithErrno(1205), new Error("closed"), undefined]) {
    let runs = 0;
    const caught = await retryOnMysqlDeadlock(async () => {
      runs++;
      throw error;
    }).then(
      () => "no error",
      (reason) => reason
    );
    t.equal(caught, error);
    t.equal(runs, 1);
  }
});

test("retryOnMysqlDeadlock - stops after another error in a later run", async (t) => {
  const errors = [errorWithErrno(1213), errorWithErrno(1205)];
  let runs = 0;
  const caught = await retryOnMysqlDeadlock(async () => {
    throw errors[runs++];
  }).catch((error) => error);
  t.equal(caught, errors[1]);
  t.equal(runs, 2);
});

const locked = () =>
  Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });

/**
 * @param {object} t
 * @returns {object} a clock that starts at 0
 */
function useClock(t) {
  const clock = sinon.useFakeTimers({ toFake: ["setTimeout", "Date"] });
  t.teardown(() => clock.restore());
  return clock;
}

test("SQLITE_BUSY_TIMEOUT_MS - three attempts fit the default store timeout", async (t) => {
  t.equal(SQLITE_BUSY_TIMEOUT_MS, 100);
});

test("SqliteSaves - runs the first attempt at once and gives its result", async (t) => {
  const attempt = sinon.fake.returns("saved");
  const save = new SqliteSaves().run(attempt);

  t.equal(attempt.callCount, 1, "before the caller waits");
  t.equal(await save, "saved");
  t.equal(attempt.callCount, 1);
});

test("SqliteSaves - tries again after the release of the lock", async (t) => {
  const clock = useClock(t);
  const attempt = sinon.stub();
  attempt.onCall(0).throws(locked());
  attempt.onCall(1).rejects(locked());
  attempt.onCall(2).returns("saved");
  const save = new SqliteSaves().run(attempt);

  await clock.tickAsync(99);
  t.equal(attempt.callCount, 2, "waits 50 ms between the attempts");
  await clock.tickAsync(1);
  t.equal(await save, "saved");
});

test("SqliteSaves - fails if the lock stays for 5 seconds", async (t) => {
  const clock = useClock(t);
  const error = locked();
  const failure = new SqliteSaves()
    .run(sinon.fake.throws(error))
    .catch((reason) => ({ reason, at: Date.now() }));

  await clock.tickAsync(6000);
  const { reason, at } = await failure;
  t.equal(reason, error);
  t.equal(at, 5000);
});

for (const reason of [new Error("no such table"), undefined]) {
  test(`SqliteSaves - does not try again after ${reason}`, async (t) => {
    const attempt = sinon.fake(() => Promise.reject(reason));
    const result = await new SqliteSaves()
      .run(attempt)
      .catch((error) => ({ error }));
    t.same(result, { error: reason });
    t.equal(attempt.callCount, 1);
  });
}

test("SqliteSaves - finish does not wait without a save in progress", async (t) => {
  const saves = new SqliteSaves();
  await saves.run(() => "saved");
  await t.rejects(saves.run(sinon.fake.throws(new Error("failed"))));

  const closeDatabase = sinon.fake();
  const finished = saves.finish(closeDatabase);
  t.equal(closeDatabase.callCount, 1, "before the caller waits");
  await finished;
  t.equal(closeDatabase.callCount, 1);
});

test("SqliteSaves - finish waits for each save, also for a failed or a later one", async (t) => {
  const clock = useClock(t);
  const saves = new SqliteSaves();
  let isLocked = true;
  const attempt = () => {
    if (isLocked) {
      throw locked();
    }
  };
  const failed = t.rejects(
    saves.run(async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
      throw new Error("failed");
    })
  );
  let closedAt;
  const finished = saves.finish(() => {
    closedAt = Date.now();
  });
  await clock.tickAsync(20);
  const later = saves.run(attempt);
  await clock.tickAsync(60);
  isLocked = false;
  await clock.tickAsync(100);

  await Promise.all([failed, later, finished]);
  t.equal(closedAt, 120);
});
