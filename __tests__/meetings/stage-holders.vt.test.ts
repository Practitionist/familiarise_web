/**
 * @vitest-environment node
 *
 * The stage list expires by itself, even when Redis fails between two commands.
 */
import { afterEach, expect, it, vi } from "vitest";
import {
  markStageHolder,
  readStageHolders,
} from "../../lib/meetings/stage-holders";
import { STAGE_QUESTION_TTL_MS } from "../../lib/meetings/stage-qa";
import { getMockRedis } from "../../lib/redis-mock";

const redis = getMockRedis();
const KEY = "stage-holders:call-1";

afterEach(() => {
  vi.restoreAllMocks();
  redis.clear();
});

it("never holds a person without an expiry", async () => {
  vi.spyOn(redis, "pexpire").mockRejectedValue(new Error("redis is away"));
  await markStageHolder("call-1", "learner-1", true);

  const held = await readStageHolders("call-1");
  const ttl = await redis.pttl(KEY);
  expect(held.length === 0 || ttl > 0).toBe(true);
});

it("lists who is on stage, and each grant renews the day", async () => {
  await markStageHolder("call-1", "learner-1", true);
  await markStageHolder("call-1", "learner-2", true);
  await markStageHolder("call-1", "learner-1", false);

  await expect(readStageHolders("call-1")).resolves.toEqual(["learner-2"]);
  const ttl = await redis.pttl(KEY);
  expect(ttl).toBeGreaterThan(STAGE_QUESTION_TTL_MS - 5_000);
  expect(ttl).toBeLessThanOrEqual(STAGE_QUESTION_TTL_MS);
});
