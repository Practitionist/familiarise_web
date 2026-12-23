/**
 * @vitest-environment node
 */

/**
 * The Postgres pool size follows the host lib/prisma.ts boots on: exactly 1 on
 * Netlify, 5 by default (2 to 10) on Vercel and long-lived containers, required
 * (1 to 10) on any other production host. A value outside the range throws at
 * module load; nothing is clamped. Only Vercel attaches the pool to the
 * function lifecycle, with a 5 s idle timeout.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Pool, PoolOptions } from "pg";

const mockAttach = vi.hoisted(() => vi.fn());
vi.mock(
  "@vercel/functions/db-connections",
  () => ({ attachDatabasePool: (pool: unknown) => mockAttach(pool) }),
  { virtual: true },
);
const mockAdapterArg = vi.hoisted(() => vi.fn());
vi.mock("@prisma/adapter-pg", () => ({
  PrismaPg: vi.fn().mockImplementation((pool: unknown) => {
    mockAdapterArg(pool);
    return {};
  }),
}));
vi.mock("@prisma/client", () => ({
  PrismaClient: class {
    $on(): void {}
    $extends(): this {
      return this;
    }
  },
}));

type Boot =
  | { ok: true; options: PoolOptions; attached: boolean }
  | { ok: false; message: string };

const HOST_KEYS = [
  "NETLIFY",
  "SITE_ID",
  "VERCEL",
  "K_SERVICE",
  "FLY_APP_NAME",
  "PG_POOL_MAX",
  "NEXT_PHASE",
] as const;

const NETLIFY = { NETLIFY: "true" };
const NETLIFY_FUNCTION = { SITE_ID: "site-1" };
const VERCEL = { VERCEL: "1" };
const CLOUD_RUN = { K_SERVICE: "web" };
const FLY = { FLY_APP_NAME: "familiarise" };
const BUILD = { NEXT_PHASE: "phase-production-build" };

beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** Boots lib/prisma.ts in a fresh registry under the given environment. */
async function boot(
  env: Record<string, string>,
  nodeEnv: "production" | "test" = "production",
): Promise<Boot> {
  const next: NodeJS.ProcessEnv = { ...process.env };
  for (const key of HOST_KEYS) delete next[key];
  jest.replaceProperty(process, "env", {
    ...next,
    ...env,
    NODE_ENV: nodeEnv,
  });
  mockAttach.mockClear();
  mockAdapterArg.mockClear();
  // The registry is fresh, so the Pool class is read from the same one lib/prisma.ts loads.
  const loaded: { Pool?: typeof Pool } = {};
  try {
    await vi.resetModules();
    await (async () => {
      loaded.Pool = (await import("pg")).Pool;
      await import("../../lib/prisma");
    })();
  } catch (error) {
    return { ok: false, message: String(error) };
  }
  const pool: unknown = mockAdapterArg.mock.calls[0]?.[0];
  if (!loaded.Pool || !(pool instanceof loaded.Pool)) {
    throw new Error("PrismaPg did not get the pg Pool");
  }
  return {
    ok: true,
    options: pool.options,
    attached: mockAttach.mock.calls.some(([arg]) => arg === pool),
  };
}

const accepts: [string, number, Record<string, string>][] = [
  ["Netlify, unset", 1, NETLIFY],
  ["Netlify, empty", 1, { ...NETLIFY, PG_POOL_MAX: "" }],
  ["Netlify, 1", 1, { ...NETLIFY, PG_POOL_MAX: "1" }],
  ["a Netlify function bundle, unset", 1, NETLIFY_FUNCTION],
  ["Netlify build, unset", 1, { ...NETLIFY, ...BUILD }],
  ["Vercel, unset", 5, VERCEL],
  ["Vercel, 2", 2, { ...VERCEL, PG_POOL_MAX: "2" }],
  ["Vercel, 10", 10, { ...VERCEL, PG_POOL_MAX: "10" }],
  ["Cloud Run, unset", 5, CLOUD_RUN],
  ["Cloud Run, 8", 8, { ...CLOUD_RUN, PG_POOL_MAX: "8" }],
  ["Fly, unset", 5, FLY],
  ["another production host, 1", 1, { PG_POOL_MAX: "1" }],
  ["another production host, 10", 10, { PG_POOL_MAX: "10" }],
  ["another host's build, unset", 10, BUILD],
];

const refuses: [string, Record<string, string>][] = [
  ["Netlify, 2", { ...NETLIFY, PG_POOL_MAX: "2" }],
  ["Netlify, 10", { ...NETLIFY, PG_POOL_MAX: "10" }],
  ["Netlify, 0", { ...NETLIFY, PG_POOL_MAX: "0" }],
  ["Netlify, not a number", { ...NETLIFY, PG_POOL_MAX: "one" }],
  ["a Netlify function bundle, 2", { ...NETLIFY_FUNCTION, PG_POOL_MAX: "2" }],
  ["Netlify build, 2", { ...NETLIFY, ...BUILD, PG_POOL_MAX: "2" }],
  ["Vercel, 1", { ...VERCEL, PG_POOL_MAX: "1" }],
  ["Vercel, 11", { ...VERCEL, PG_POOL_MAX: "11" }],
  ["Vercel, 2.5", { ...VERCEL, PG_POOL_MAX: "2.5" }],
  ["Cloud Run, 1", { ...CLOUD_RUN, PG_POOL_MAX: "1" }],
  ["Fly, 11", { ...FLY, PG_POOL_MAX: "11" }],
  ["another production host, unset", {}],
  ["another production host, 11", { PG_POOL_MAX: "11" }],
  ["another production host, 0", { PG_POOL_MAX: "0" }],
  ["another host's build, not a number", { ...BUILD, PG_POOL_MAX: "x" }],
];

describe("the pool size per runtime", () => {
  it.each(accepts)("%s boots with a pool of %d", async (_, max, env) => {
    const result = await boot(env);
    expect(result.ok && result.options.max).toBe(max);
  });

  it.each(refuses)("%s throws at module load", async (_, env) => {
    const result = await boot(env);
    expect(result.ok ? "booted" : result.message).toMatch(/PG_POOL_MAX/);
  });

  it("development and test keep pg's 10 and take any positive override", async () => {
    const unset = await boot({}, "test");
    const one = await boot({ PG_POOL_MAX: "1" }, "test");
    const junk = await boot({ PG_POOL_MAX: "-1" }, "test");
    expect(unset.ok && unset.options.max).toBe(10);
    expect(one.ok && one.options.max).toBe(1);
    expect(junk.ok).toBe(false);
  });
});

describe("attaching the pool to the function lifecycle", () => {
  it("attaches on Vercel only, with a 5 s idle timeout there", async () => {
    const vercel = await boot(VERCEL);
    const netlify = await boot(NETLIFY);
    const cloudRun = await boot(CLOUD_RUN);
    expect(vercel.ok && vercel.attached).toBe(true);
    expect(vercel.ok && vercel.options.idleTimeoutMillis).toBe(5_000);
    expect(netlify.ok && netlify.attached).toBe(false);
    expect(netlify.ok && netlify.options.idleTimeoutMillis).toBe(60_000);
    expect(cloudRun.ok && cloudRun.attached).toBe(false);
  });
});
