import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { Redis } from "ioredis";
import { idempotency } from "../packages/frameworks/hono/index.js";
import { RedisIdempotencyStore } from "../packages/stores/redis/node-redis.js";
import { ulid } from "ulid";

const app = new Hono();

// Configure Redis client
const redis = new Redis({
  host: process.env.REDIS_HOST || "localhost",
  port: parseInt(process.env.REDIS_PORT || "6379"),
  password: process.env.REDIS_PASSWORD,
  retryStrategy: (times) => {
    const delay = Math.min(times * 50, 2000);
    return delay;
  }
});

const store = new RedisIdempotencyStore({ client: redis });

// Basic usage with Redis persistence
app.post("/orders", idempotency({ store }), async (c) => {
  const body = await c.req.json();
  const orderId = ulid();

  console.log(`Creating order: ${orderId}`);

  return c.json(
    {
      id: orderId,
      status: "created",
      ...body
    },
    201
  );
});

// Endpoint requiring idempotency key
app.post("/payments", idempotency({ store }), async (c) => {
  const body = await c.req.json();
  const paymentId = ulid();

  console.log(`Processing payment: ${paymentId}`);

  return c.json(
    {
      id: paymentId,
      status: "completed",
      ...body
    },
    200
  );
});

serve(
  {
    fetch: app.fetch,
    port: 3000
  },
  (info) => {
    console.log(`Server running at http://localhost:${info.port}`);
    console.log(
      `Using Redis storage at ${process.env.REDIS_HOST || "localhost"}:${process.env.REDIS_PORT || "6379"}`
    );
    console.log("");
    console.log("Try these requests:");
    console.log("");
    console.log("# Create order (required idempotency-key)");
    console.log("curl -X POST http://localhost:3000/orders \\");
    console.log('  -H "Content-Type: application/json" \\');
    console.log('  -H "idempotency-key: demo-order-000000000001" \\');
    console.log('  -d \'{"item": "widget", "quantity": 5}\'');
    console.log("");
    console.log("# Replay - same key and body returns cached response");
    console.log("curl -X POST http://localhost:3000/orders \\");
    console.log('  -H "Content-Type: application/json" \\');
    console.log('  -H "idempotency-key: demo-order-000000000001" \\');
    console.log('  -d \'{"item": "widget", "quantity": 5}\'');
    console.log("");
    console.log("# Payment (required idempotency-key)");
    console.log("curl -X POST http://localhost:3000/payments \\");
    console.log('  -H "Content-Type: application/json" \\');
    console.log('  -H "idempotency-key: demo-payment-000000000456" \\');
    console.log('  -d \'{"amount": 100, "currency": "USD"}\'');
    console.log("");
  }
);

// Graceful shutdown
process.on("SIGINT", async () => {
  console.log("\nShutting down...");
  await store.close();
  process.exit(0);
});
