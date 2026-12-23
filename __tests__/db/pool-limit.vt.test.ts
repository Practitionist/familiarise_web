/**
 * @vitest-environment node
 */

/**
 * `poolLimit()` follows the pool lib/prisma.ts opens, not the raw variable: a
 * one-connection host gets one read in flight whether or not PG_POOL_MAX is set.
 */

import { afterEach, expect, it, vi } from "vitest";
import { poolLimit } from "../../lib/db/bounded";

const HOST_KEYS = [
  "NETLIFY",
  "SITE_ID",
  "VERCEL",
  "K_SERVICE",
  "FLY_APP_NAME",
  "PG_POOL_MAX",
  "NEXT_PHASE",
] as const;

function limitUnder(
  env: Record<string, string>,
  nodeEnv: "production" | "test" = "production",
): number {
  const next: NodeJS.ProcessEnv = { ...process.env };
  for (const key of HOST_KEYS) delete next[key];
  process.env = { ...next, ...env, NODE_ENV: nodeEnv };
  return poolLimit();
}

const realEnv = process.env;

afterEach(() => {
  process.env = realEnv;
  vi.restoreAllMocks();
});

it.each([
  ["Netlify with PG_POOL_MAX unset", { NETLIFY: "true" }],
  ["a Netlify function bundle with PG_POOL_MAX unset", { SITE_ID: "site-1" }],
  ["Netlify with PG_POOL_MAX=1", { NETLIFY: "true", PG_POOL_MAX: "1" }],
  ["another production host with PG_POOL_MAX=1", { PG_POOL_MAX: "1" }],
])("%s runs one read at a time", (_name, env) => {
  expect(limitUnder(env)).toBe(1);
});

it.each([
  ["Vercel with PG_POOL_MAX unset", { VERCEL: "1" }],
  ["Cloud Run with PG_POOL_MAX=8", { K_SERVICE: "web", PG_POOL_MAX: "8" }],
  ["another production host with PG_POOL_MAX=5", { PG_POOL_MAX: "5" }],
])("%s runs six reads at a time", (_name, env) => {
  expect(limitUnder(env)).toBe(6);
});

it("a test or development process follows PG_POOL_MAX and defaults to six", () => {
  expect(limitUnder({}, "test")).toBe(6);
  expect(limitUnder({ PG_POOL_MAX: "1" }, "test")).toBe(1);
});

it("refuses a pool size the host cannot have, as lib/prisma.ts does at boot", () => {
  expect(() => limitUnder({ NETLIFY: "true", PG_POOL_MAX: "4" })).toThrow(
    /PG_POOL_MAX/,
  );
});
