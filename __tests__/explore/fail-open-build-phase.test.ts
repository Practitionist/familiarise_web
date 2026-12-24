/**
 * Which database errors are transient, and the retry that only `next build` gets.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { PHASE_PRODUCTION_BUILD } from "next/constants";

import { isTransientDbError, withBuildTimeRetry } from "@/lib/data/fail-open";

const transient = Object.assign(new Error("pool timeout"), { code: "P2024" });
const real = new Error("Cannot read properties of undefined (reading 'map')");

const originalPhase = process.env.NEXT_PHASE;

afterEach(() => {
  if (originalPhase === undefined) delete process.env.NEXT_PHASE;
  else process.env.NEXT_PHASE = originalPhase;
});

function setBuildPhase(on: boolean) {
  if (on) process.env.NEXT_PHASE = PHASE_PRODUCTION_BUILD;
  else delete process.env.NEXT_PHASE;
}

describe("fail-open transient classification", () => {
  it("treats pool timeouts as transient and mapper bugs as real", () => {
    expect(isTransientDbError(transient)).toBe(true);
    expect(isTransientDbError(real)).toBe(false);
  });
});

describe("withBuildTimeRetry", () => {
  // A request-time retry was tried and reverted in #1123: it doubles the query
  // count per render under PG_POOL_MAX=1 and can push a failing render past the
  // Netlify function ceiling, where the response is a bare platform 500 with no
  // error boundary at all. Pin the build-only shape so it does not creep back.
  it("does not retry at request time — one attempt, error propagates", async () => {
    setBuildPhase(false);
    const read = vi.fn().mockRejectedValue(transient);
    await expect(withBuildTimeRetry(read)).rejects.toThrow(transient);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("retries a transient failure during the build and succeeds", async () => {
    setBuildPhase(true);
    const read = vi
      .fn()
      .mockRejectedValueOnce(transient)
      .mockResolvedValue("ok");
    await expect(withBuildTimeRetry(read)).resolves.toBe("ok");
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("gives up after the configured build attempts and fails the build", async () => {
    setBuildPhase(true);
    const read = vi.fn().mockRejectedValue(transient);
    await expect(withBuildTimeRetry(read)).rejects.toThrow(transient);
    expect(read).toHaveBeenCalledTimes(3);
  });

  it("does not retry a non-transient error during the build", async () => {
    setBuildPhase(true);
    const read = vi.fn().mockRejectedValue(real);
    await expect(withBuildTimeRetry(read)).rejects.toThrow(real);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("does not retry a non-transient error at request time", async () => {
    setBuildPhase(false);
    const read = vi.fn().mockRejectedValue(real);
    await expect(withBuildTimeRetry(read)).rejects.toThrow(real);
    expect(read).toHaveBeenCalledTimes(1);
  });
});
