import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { Pool } = require("pg");
const mysql = require("mysql2/promise");
import { Redis } from "ioredis";
import { readPort } from "./env.js";
import { POSTGRES_PORT } from "./postgres.js";
import { REDIS_PORT } from "./redis.js";

const MYSQL_PORT = readPort("MYSQL_PORT", 3307);

function log(message) {
  console.log(`[prereqs] ${message}`);
}

function error(message) {
  console.error(`[prereqs] ERROR: ${message}`);
}

function describeError(err) {
  return err instanceof Error ? err.message : String(err);
}

// container.sh waits for its own servers. The retries are for other servers,
// which can still be starting.
async function verifyPostgresConnection(maxRetries = 10) {
  let lastError;
  for (let i = 0; i < maxRetries; i++) {
    const pool = new Pool({
      host: "localhost",
      port: POSTGRES_PORT,
      database: "test",
      user: "idempot",
      password: "idempot",
      connectionTimeoutMillis: 5000
    });
    try {
      await pool.query("SELECT 1");
      return true;
    } catch (err) {
      lastError = err;
      await new Promise((r) => setTimeout(r, 500));
    } finally {
      await pool.end();
    }
  }
  error(`Cannot connect to Postgres: ${describeError(lastError)}`);
  return false;
}

async function verifyRedisConnection(maxRetries = 10) {
  let lastError;
  for (let i = 0; i < maxRetries; i++) {
    const client = new Redis({
      host: "127.0.0.1",
      port: REDIS_PORT,
      connectTimeout: 5000,
      maxRetriesPerRequest: 1,
      retryStrategy: () => null
    });
    try {
      await client.ping();
      return true;
    } catch (err) {
      lastError = err;
      await new Promise((r) => setTimeout(r, 500));
    } finally {
      client.disconnect();
    }
  }
  error(`Cannot connect to Redis: ${describeError(lastError)}`);
  return false;
}

async function verifyMysqlConnection(maxRetries = 10) {
  let lastError;
  for (let i = 0; i < maxRetries; i++) {
    try {
      const connection = await mysql.createConnection({
        host: "localhost",
        port: MYSQL_PORT,
        database: "test",
        user: "idempot",
        password: "idempot",
        allowPublicKeyRetrieval: true,
        connectTimeout: 5000
      });
      try {
        await connection.query("SELECT 1");
        return true;
      } finally {
        await connection.end().catch(() => {});
      }
    } catch (err) {
      lastError = err;
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  error(`Cannot connect to MySQL: ${describeError(lastError)}`);
  return false;
}

async function checkPrereqs() {
  log("Checking the servers for the integration tests...");

  const pgConn = await verifyPostgresConnection();
  if (!pgConn) {
    error("Postgres connection verification failed");
    return false;
  }
  log("Postgres connection verified");

  const redisConn = await verifyRedisConnection();
  if (!redisConn) {
    error("Redis connection verification failed");
    return false;
  }
  log("Redis connection verified");

  const mysqlConn = await verifyMysqlConnection();
  if (!mysqlConn) {
    error("MySQL connection verification failed");
    return false;
  }
  log("MySQL connection verified");

  log("All prerequisites satisfied!");
  return true;
}

checkPrereqs()
  .then((ok) => {
    process.exit(ok ? 0 : 1);
  })
  .catch((err) => {
    error(err.message);
    process.exit(1);
  });
