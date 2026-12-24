/** Sees a second writer wait for a booking's appointment lock on the database tier. */
import { vi } from "vitest";
import { getMockRedis } from "../../../lib/redis-mock";

/**
 * Records every refused attempt at `appointment-lock:<appointmentId>` on the
 * test tier's in-memory Redis; `until` resolves at the first, or fails after `timeoutMs`.
 */
export function watchLockRefusals(appointmentId: string) {
  const key = `appointment-lock:${appointmentId}`;
  const redis = getMockRedis();
  const set = redis.set.bind(redis);
  let refused = 0;
  const spy = vi
    .spyOn(redis, "set")
    .mockImplementation(async (...args: Parameters<typeof redis.set>) => {
      const answer = await set(...args);
      if (args[0] === key && args[2]?.nx && answer === null) refused += 1;
      return answer;
    });
  return {
    restore: () => spy.mockRestore(),
    until: async (timeoutMs: number) => {
      const deadline = Date.now() + timeoutMs;
      while (refused === 0) {
        if (Date.now() > deadline) {
          throw new Error(`no attempt at ${key} was refused`);
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    },
  };
}
