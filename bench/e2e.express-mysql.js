import { MysqlIdempotencyStore } from "../packages/stores/mysql/node-mysql.js";
import {
  createExpressApp,
  startServer,
  stopServer
} from "./lib/express-harness.js";
import { createE2EBenchmarkModule } from "./lib/e2e-module.js";

let tableCounter = 0;

/**
 * Create a store backed by a fresh, uniquely named table so each phase
 * (warmup and timed) starts with an empty table. The request that
 * createE2EBenchmarkModule sends before each phase creates the table.
 */
async function createStore() {
  tableCounter += 1;
  // The pid namespaces the table so concurrent suite runs on one
  // machine cannot drop each other's tables mid-phase.
  const tableName = `bench_mysql_${process.pid}_${tableCounter}`;
  return new MysqlIdempotencyStore({
    host: "localhost",
    port: Number(process.env.MYSQL_PORT ?? 3306),
    database: "test",
    user: "idempot",
    password: "idempot",
    allowPublicKeyRetrieval: true,
    tableName
  });
}

async function teardownStore(store) {
  try {
    await store.pool.query(`DROP TABLE IF EXISTS \`${store.tableName}\``);
  } finally {
    // The pool is released even when the DROP fails (lost connection).
    await store.close();
  }
}

/**
 * Three timed paths and the shared lifecycle are documented in
 * createE2EBenchmarkModule (bench/lib/e2e-module.js).
 */
async function createRun() {
  const store = await createStore();
  const { server, send } = await startServer(createExpressApp(store));
  return {
    send,
    close: async () => {
      try {
        await stopServer(server);
      } finally {
        await teardownStore(store);
      }
    }
  };
}

async function createBaselineRun() {
  const { server, send } = await startServer(createExpressApp(null));
  return {
    send,
    close: () => stopServer(server)
  };
}

export default createE2EBenchmarkModule({
  name: "e2e.express-mysql",
  createRun,
  createBaselineRun,
  settleMs: 50
});
