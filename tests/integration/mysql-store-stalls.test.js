import { once } from "node:events";
import net from "node:net";
import { mock } from "node:test";
import { setImmediate, setTimeout as sleep } from "node:timers/promises";
import t from "tap";
import mysql2 from "mysql2";
import { MysqlIdempotencyStore } from "../../packages/stores/mysql/node-mysql.js";
import { generateTableName } from "./shared/mysql-helpers.js";
import { nodeMysqlOptions } from "./shared/mysql.js";

/**
 * Start a MySQL server that accepts connections, but answers queries only
 * while `server.replies` is true.
 * @param {object} t
 * @returns {Promise<{port: number, replies: boolean, queries: string[]}>}
 */
async function startServer(t) {
  const server = { replies: false, queries: [] };
  const listener = mysql2.createServer();
  const connections = new Set();
  listener.on("connection", (connection) => {
    connections.add(connection);
    connection.on("error", () => {});
    connection.serverHandshake({
      protocolVersion: 10,
      serverVersion: "8.4.0",
      connectionId: connections.size,
      statusFlags: 2,
      characterSet: 45,
      capabilityFlags: 0xffffff,
      authCallback(_, accept) {
        accept();
        connection._resetSequenceId();
      }
    });
    const answer = (sql) => {
      server.queries.push(sql);
      if (!server.replies) {
        return;
      }
      if (sql.startsWith("SHOW INDEX")) {
        connection.writeError({ code: 1146, message: "No such table" });
      } else {
        connection.writeOk();
      }
      connection._resetSequenceId();
    };
    connection.on("query", answer);
    // mysql2 reports SET statements with this event.
    connection.on("stmt_prepare", answer);
  });
  // Like a frozen server, do not close this side when the client closes.
  listener._server.allowHalfOpen = true;
  listener.listen(0, "127.0.0.1");
  await once(listener._server, "listening");
  t.teardown(() => {
    for (const connection of connections) {
      connection.stream.destroy();
    }
    listener.close();
  });
  server.port = listener._server.address().port;
  return server;
}

/**
 * @param {number} port
 * @returns {MysqlIdempotencyStore} a store with one connection
 */
function createStore(port) {
  return new MysqlIdempotencyStore({
    host: "127.0.0.1",
    port,
    user: "idempot",
    connectionLimit: 1
  });
}

/**
 * Replace setTimeout, also in mysql2, so that a test can pass a time limit
 * without a wait. The sockets stay real.
 * @param {object} t
 * @returns {{passLimit: (operation: Promise<any>, isStalled: () => boolean, ms: number) => Promise<void>, restore: () => void}}
 *   passLimit() moves the time forward by `ms` when the operation is stalled
 */
function mockTimeouts(t) {
  mock.timers.enable({ apis: ["setTimeout"] });
  t.teardown(() => mock.timers.reset());
  return {
    async passLimit(operation, isStalled, ms) {
      operation.catch(() => {});
      while (!isStalled()) {
        await setImmediate();
      }
      mock.timers.tick(ms);
    },
    restore: () => mock.timers.reset()
  };
}

t.test("a stalled setup does not keep the only connection", async (t) => {
  t.capture(console, "error");
  const timeouts = mockTimeouts(t);
  const server = await startServer(t);
  const store = createStore(server.port);
  const connections = [];
  store.pool.on("connection", (connection) => connections.push(connection));

  const claim = store.startProcessing("key", "fp", 60000);
  await timeouts.passLimit(claim, () => server.queries.length > 0, 5000);
  await t.rejects(claim, /did not finish/);
  timeouts.restore();
  t.equal(server.queries.length, 1);
  t.equal(connections[0].stream.destroyed, true, "leaves no socket open");

  server.replies = true;
  await store.startProcessing("key", "fp", 60000);
  t.match(server.queries.at(-1), /^INSERT/);
  await store.close();
});

t.test("close ends while the setup is stalled", async (t) => {
  const log = t.capture(console, "error");
  const server = await startServer(t);
  const store = createStore(server.port);
  const claim = store.startProcessing("key", "fp", 60000);
  claim.catch(() => {});
  while (server.queries.length === 0) {
    await sleep(10);
  }

  const outcome = await Promise.race([
    store.close().then(() => "closed"),
    sleep(1000).then(() => "pending")
  ]);

  t.equal(outcome, "closed");
  await t.rejects(claim, /store is closed/);
  t.same(log(), []);
});

t.test("recovers from connection attempts without a reply", async (t) => {
  t.capture(console, "error");
  const timeouts = mockTimeouts(t);
  const options = nodeMysqlOptions(generateTableName());
  const sockets = new Set();
  let silent = true;
  let attempts = 0;
  const proxy = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    if (silent) {
      attempts++;
      return;
    }
    const upstream = net.connect(options.port, options.host);
    sockets.add(upstream);
    upstream.on("error", () => {});
    socket.pipe(upstream).pipe(socket);
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  const store = new MysqlIdempotencyStore({
    ...options,
    host: "127.0.0.1",
    port: proxy.address().port,
    connectionLimit: 1
  });
  t.teardown(async () => {
    await store.pool.query(`DROP TABLE IF EXISTS \`${options.tableName}\``);
    await store.close();
    for (const socket of sockets) {
      socket.destroy();
    }
    proxy.close();
  });

  for (const attempt of [1, 2]) {
    const lookup = store.lookup("key", "fp");
    await timeouts.passLimit(lookup, () => attempts === attempt, 4000);
    await t.rejects(lookup, { code: "ETIMEDOUT" });
  }
  timeouts.restore();
  silent = false;

  t.same(await store.lookup("key", "fp"), { byKey: null, byFingerprint: null });
});

t.test("close fails when a connection attempt gets no reply", async (t) => {
  t.capture(console, "error");
  const sockets = [];
  const silent = net.createServer((socket) => sockets.push(socket));
  silent.listen(0, "127.0.0.1");
  await once(silent, "listening");
  t.teardown(() => {
    for (const socket of sockets) {
      socket.destroy();
    }
    silent.close();
  });
  const store = new MysqlIdempotencyStore({
    host: "127.0.0.1",
    port: silent.address().port,
    connectTimeout: 300
  });
  const lookup = store.lookup("key", "fp");
  lookup.catch(() => {});
  while (sockets.length === 0) {
    await sleep(10);
  }

  await t.rejects(store.close(), { code: "ETIMEDOUT" });
  await t.rejects(lookup, /store is closed/);
});
