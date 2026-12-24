/**
 * @vitest-environment node
 */

// A write whose reply is the value it replaced must never be resent: a resent
// SET ... GET answers with the value the first attempt wrote.
import { expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";

it("the single-attempt client sends SET ... GET once and surfaces a lost reply", async () => {
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("UPSTASH_REDIS_REST_URL", "https://redis.test");
  vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", "token");
  // The real SDK over a transport whose reply never arrives.
  const lostReply = new TypeError("fetch failed");
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(lostReply);
  vi.resetModules();
  const { redisSingleAttempt: client } =
    await vi.importActual<typeof import("../../lib/redis")>("../../lib/redis");

  await expect(
    client.set("ops:active_cron_platform", "paused-prelaunch", { get: true }),
  ).rejects.toBe(lostReply);
  expect(fetchSpy).toHaveBeenCalledTimes(1);
});

it("the fleet-switch write goes through the single-attempt client", () => {
  const source = fs.readFileSync(
    path.join(process.cwd(), "app/api/admin/system-jobs/fleet-switch/route.ts"),
    "utf8",
  );
  expect(source).toMatch(/redisSingleAttempt\.set\(\s*ACTIVE_PLATFORM_KEY/);
});
