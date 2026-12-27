/**
 * @vitest-environment node
 */

// Invariant: the test Redis answers the two maintenance scripts as the Lua does: the
// intent only rises, a publish is refused only below the stored revision, and an applied
// publish reports whether a newer intent is already recorded.

import { expect, it } from "vitest";
import { MockRedis } from "@/lib/redis-mock";

const KEYS = [
  "maintenance:phase",
  "maintenance:config",
  "maintenance:revision",
  "maintenance:intent",
];

it("raises the intent and never lowers it", async () => {
  const redis = new MockRedis();
  await redis.eval("-- maintenance-intent", ["maintenance:intent"], ["5"]);
  await redis.eval("-- maintenance-intent", ["maintenance:intent"], ["3"]);
  await expect(redis.get("maintenance:intent")).resolves.toBe("5");
});

it("refuses a lower revision and accepts an equal one", async () => {
  const redis = new MockRedis();
  const publish = (phase: string, revision: string) =>
    redis.eval("-- maintenance-mirror-publish", KEYS, [phase, "{}", revision]);

  await expect(publish("OFFLINE", "5")).resolves.toBe(1);
  await expect(publish("DEGRADED", "4")).resolves.toBe(0);
  await expect(redis.get("maintenance:phase")).resolves.toBe("OFFLINE");
  await redis.del("maintenance:phase");
  await expect(publish("OFFLINE", "5")).resolves.toBe(1);
  await expect(redis.get("maintenance:phase")).resolves.toBe("OFFLINE");
});

it("reports an applied publish that a newer intent is already ahead of", async () => {
  const redis = new MockRedis();
  await redis.eval("-- maintenance-intent", ["maintenance:intent"], ["6"]);
  await expect(
    redis.eval("-- maintenance-mirror-publish", KEYS, ["OFF", "{}", "5"]),
  ).resolves.toBe(2);
  await expect(redis.get("maintenance:revision")).resolves.toBe("5");
});
