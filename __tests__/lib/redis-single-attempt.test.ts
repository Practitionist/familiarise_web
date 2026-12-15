/**
 * @jest-environment node
 */

// A write whose reply is the value it replaced must never be resent: a resent
// SET ... GET answers with the value the first attempt wrote.
import fs from "node:fs";
import path from "node:path";

it("the single-attempt client sends SET ... GET once and surfaces a lost reply", async () => {
  jest.replaceProperty(process, "env", {
    ...process.env,
    NODE_ENV: "production",
    UPSTASH_REDIS_REST_URL: "https://redis.test",
    UPSTASH_REDIS_REST_TOKEN: "token",
  });
  // The real SDK over a transport whose reply never arrives.
  const lostReply = new TypeError("fetch failed");
  const fetchSpy = jest.spyOn(globalThis, "fetch").mockRejectedValue(lostReply);
  let client: (typeof import("../../lib/redis"))["redisSingleAttempt"] | null =
    null;
  jest.isolateModules(() => {
    client =
      jest.requireActual<typeof import("../../lib/redis")>(
        "../../lib/redis",
      ).redisSingleAttempt;
  });

  await expect(
    client!.set("ops:active_cron_platform", "paused-prelaunch", { get: true }),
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
