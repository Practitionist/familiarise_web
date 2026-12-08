/**
 * @jest-environment node
 */

// A write whose reply is the value it replaced must never be resent: a resent
// SET ... GET answers with the value the first attempt wrote.
import fs from "node:fs";
import path from "node:path";

const mockConstructed: Array<Record<string, unknown>> = [];
jest.mock("@upstash/redis", () => ({
  Redis: class {
    constructor(opts: Record<string, unknown>) {
      mockConstructed.push(opts);
    }
  },
}));

it("the single-attempt client turns the SDK retry off, and the shared client keeps it", () => {
  jest.replaceProperty(process, "env", {
    ...process.env,
    NODE_ENV: "production",
    UPSTASH_REDIS_REST_URL: "https://redis.test",
    UPSTASH_REDIS_REST_TOKEN: "token",
  });
  jest.isolateModules(() => {
    const mod: typeof import("../../lib/redis") =
      jest.requireActual("../../lib/redis");
    expect(mod.redisSingleAttempt).not.toBe(mod.default);
  });

  expect(mockConstructed).toEqual([
    { url: "https://redis.test", token: "token" },
    { url: "https://redis.test", token: "token", retry: false },
  ]);
});

it("the fleet-switch write goes through the single-attempt client", () => {
  const source = fs.readFileSync(
    path.join(process.cwd(), "app/api/admin/system-jobs/fleet-switch/route.ts"),
    "utf8",
  );
  expect(source).toMatch(/redisSingleAttempt\.set\(\s*ACTIVE_PLATFORM_KEY/);
});
