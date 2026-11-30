// Cluster-wide Bus and Limiter on Redis, using Bun's built-in client.

import { RedisClient } from "bun";
import { MemoryBus } from "./storage.ts";
import type { Bus, Limiter } from "./storage.ts";

const WAKE_CHANNEL = "mesh:wake";

/**
 * Long-polls park on the node that received them. A message may arrive through any node, so the wake-up is
 * published to all of them and each node wakes its own waiters.
 */
export class RedisBus implements Bus {
  private local = new MemoryBus();
  private pub: RedisClient;
  private sub: RedisClient;

  private constructor(pub: RedisClient, sub: RedisClient) {
    this.pub = pub;
    this.sub = sub;
  }

  static async connect(url: string): Promise<RedisBus> {
    const pub = new RedisClient(url);
    const sub = new RedisClient(url); // a subscribed connection can do nothing else
    await Promise.all([pub.connect(), sub.connect()]);
    const bus = new RedisBus(pub, sub);
    await sub.subscribe(WAKE_CHANNEL, (handle) => bus.local.publish(handle));
    return bus;
  }

  publish(handle: string) {
    this.local.publish(handle);
    // Best effort: if Redis is briefly unreachable the waiter simply returns at its timeout and polls again.
    this.pub.publish(WAKE_CHANNEL, handle).catch(() => {});
  }

  wait(handle: string, ms: number, signal?: AbortSignal) {
    return this.local.wait(handle, ms, signal);
  }

  get size() {
    return this.local.size;
  }

  close() {
    this.local.close();
    this.sub.close();
    this.pub.close();
  }
}

// Atomic fixed window: refuse without counting when the cost would overshoot.
const HIT = `
  local n = tonumber(redis.call('GET', KEYS[1]) or '0')
  if n + tonumber(ARGV[1]) > tonumber(ARGV[2]) then return 0 end
  redis.call('INCRBY', KEYS[1], ARGV[1])
  if n == 0 then redis.call('PEXPIRE', KEYS[1], ARGV[3]) end
  return 1`;

export class RedisLimiter implements Limiter {
  private redis: RedisClient;

  private constructor(redis: RedisClient) {
    this.redis = redis;
  }

  static async connect(url: string): Promise<RedisLimiter> {
    const redis = new RedisClient(url);
    await redis.connect();
    return new RedisLimiter(redis);
  }

  async hit(key: string, max: number, windowMs: number, cost = 1) {
    if (max <= 0) return true;
    const ok = await this.redis.send("EVAL", [HIT, "1", "mesh:rl:" + key, String(cost), String(max), String(windowMs)]);
    return Number(ok) === 1;
  }

  async once(key: string, ttlMs: number) {
    return (await this.redis.send("SET", ["mesh:once:" + key, "1", "NX", "PX", String(ttlMs)])) === "OK";
  }

  close() {
    this.redis.close();
  }
}
