/**
 * @vitest-environment node
 */

// Invariant: the maintenance mirror client makes one attempt and aborts it after one
// second, so a stalled Upstash never leaves a phase read or a publish in flight.

import { afterEach, expect, it, vi } from "vitest";
import type * as RedisModule from "@/lib/redis";

const mockRedisConfigs: Record<string, unknown>[] = vi.hoisted(() => []);

vi.mock("@upstash/redis", () => ({
  Redis: class {
    constructor(config: Record<string, unknown>) {
      mockRedisConfigs.push(config);
    }
  },
}));

const env = { ...process.env };

afterEach(() => {
  process.env = { ...env };
});

it("builds the maintenance client with no retry and a fresh one-second abort per request", async () => {
  process.env = {
    ...env,
    NODE_ENV: "production",
    UPSTASH_REDIS_REST_URL: "https://redis.example",
    UPSTASH_REDIS_REST_TOKEN: "token",
  };
  vi.resetModules();
  await (async () => {
    await vi.importActual<typeof RedisModule>("../../lib/redis");
  })();

  // Three clients: the shared one retries, the fleet-switch and maintenance ones send once.
  expect(mockRedisConfigs).toHaveLength(3);
  const [shared, singleAttempt, config] = mockRedisConfigs;
  expect(shared).toEqual({ url: "https://redis.example", token: "token" });
  expect(singleAttempt).toEqual({
    url: "https://redis.example",
    token: "token",
    retry: { retries: 0 },
  });
  expect(config).toMatchObject({ retry: { retries: 0 } });
  const signal = config?.signal;
  expect(typeof signal).toBe("function");
  const first = (signal as () => AbortSignal)();
  expect(first).toBeInstanceOf(AbortSignal);
  expect((signal as () => AbortSignal)()).not.toBe(first);
});
