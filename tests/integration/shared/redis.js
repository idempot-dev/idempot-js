import { Redis } from "ioredis";
import { ulid } from "ulid";
import { RedisIdempotencyStore } from "../../../packages/stores/redis/node-redis.js";
import { readPort } from "./env.js";

export const DEFAULT_REDIS_PORT = 6379;
export const REDIS_PORT = readPort("REDIS_PORT", DEFAULT_REDIS_PORT);

export async function createRedisStore(options = {}) {
  const prefix = `test${ulid()}`;
  const client = new Redis({
    host: "127.0.0.1",
    port: REDIS_PORT,
    ...options,
    keyPrefix: `${prefix}:`
  });
  return {
    store: new RedisIdempotencyStore({ client }),
    client,
    prefix
  };
}

export async function cleanupRedis(client) {
  if (client) {
    // KEYS returns full names, but DEL adds the client's prefix again.
    const { keyPrefix } = client.options;
    const keys = await client.keys(`${keyPrefix}*`);
    if (keys.length > 0) {
      await client.del(...keys.map((key) => key.slice(keyPrefix.length)));
    }
  }
}
