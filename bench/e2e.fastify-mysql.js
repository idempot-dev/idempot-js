import { MysqlIdempotencyStore } from "../packages/stores/mysql/node-mysql.js";
import { createFastifyApp, send } from "./lib/fastify-harness.js";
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

async function teardownStore(state) {
  if (state.store) {
    try {
      await state.store.pool.query(
        `DROP TABLE IF EXISTS \`${state.store.tableName}\``
      );
    } finally {
      // The pool is released even when the DROP fails (lost connection).
      await state.store.close();
      state.store = null;
      state.app = null;
    }
  }
}

/**
 * Three timed paths and the shared lifecycle are documented in
 * createE2EBenchmarkModule (bench/lib/e2e-module.js).
 */
async function createRun() {
  const state = {};
  state.store = await createStore();
  state.app = createFastifyApp(state.store);
  return {
    send: (opts) => send(state.app, opts),
    close: () => teardownStore(state)
  };
}

function createBaselineRun() {
  const app = createFastifyApp(null);
  return {
    send: (opts) => send(app, opts),
    close: async () => {}
  };
}

export default createE2EBenchmarkModule({
  name: "e2e.fastify-mysql",
  createRun,
  createBaselineRun,
  settleMs: 50
});
