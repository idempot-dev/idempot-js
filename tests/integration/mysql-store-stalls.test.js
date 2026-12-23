import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import t from "tap";
import mysql2 from "mysql2";
import { MysqlIdempotencyStore } from "../../packages/stores/mysql/node-mysql.js";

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
      if (!server.replies) return;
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
    for (const connection of connections) connection.stream.destroy();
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

t.test("a stalled setup does not keep the only connection", async (t) => {
  t.capture(console, "error");
  const server = await startServer(t);
  const store = createStore(server.port);
  const connections = [];
  store.pool.on("connection", (connection) => connections.push(connection));

  await t.rejects(store.startProcessing("key", "fp", 60000), /did not finish/);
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
  while (server.queries.length === 0) await sleep(10);

  const outcome = await Promise.race([
    store.close().then(() => "closed"),
    sleep(1000).then(() => "pending")
  ]);

  t.equal(outcome, "closed");
  await t.rejects(claim, /store is closed/);
  t.same(log(), []);
});
