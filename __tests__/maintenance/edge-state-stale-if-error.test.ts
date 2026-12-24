/**
 * @vitest-environment node
 */

// Invariant: a failed Upstash read keeps serving the last confirmed maintenance state. For a minute
// money and booking writes follow it too; from then to 15 minutes it is marked unreadable, so those
// writes fail closed. A key Redis does not hold is never read as OFF.

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { MaintenanceState } from "@/lib/maintenance-edge";

type Edge = typeof import("@/lib/maintenance-edge");

async function loadFresh(): Promise<Edge> {
  let mod: Edge | undefined;
  vi.resetModules();
  await (async () => {
    mod = await vi.importActual<Edge>("../../lib/maintenance-edge");
  })();
  if (!mod) throw new Error("module did not load");
  return mod;
}

// The edge reads phase, config, revision and intent with one MGET; only the phase is set here.
function okResponse(phase: string | null): Response {
  return new Response(JSON.stringify({ result: [phase, null, null, null] }), {
    status: 200,
  });
}

const env = { ...process.env };
let nowMs = 1_000_000;

beforeEach(() => {
  process.env.UPSTASH_REDIS_REST_URL = "https://redis.example";
  process.env.UPSTASH_REDIS_REST_TOKEN = "token";
  nowMs = 1_000_000;
  vi.spyOn(Date, "now").mockImplementation(() => nowMs);
});

afterEach(() => {
  vi.restoreAllMocks();
  process.env = { ...env };
});

const OFF: MaintenanceState = {
  phase: "OFF",
  reason: null,
  estimatedEnd: null,
  bypassSecret: null,
};

it("follows the last confirmed state for a minute of failed reads, then marks it unreadable", async () => {
  const edge = await loadFresh();
  const fetchSpy = vi
    .spyOn(global, "fetch")
    .mockImplementation(async () => okResponse("OFF"));
  await expect(edge.getMaintenanceState()).resolves.toEqual(OFF);

  fetchSpy.mockRejectedValue(new Error("The operation was aborted"));
  nowMs += 20_000;
  await expect(edge.getMaintenanceState()).resolves.toEqual(OFF);
  // The kept answer is cached no longer than the minute it was served under.
  nowMs += 35_000;
  await expect(edge.getMaintenanceState()).resolves.toEqual(OFF);
  nowMs += 5_000;
  await expect(edge.getMaintenanceState()).resolves.toEqual({
    ...OFF,
    unreadable: true,
    unreadableCause: "unreachable",
  });
});

it("keeps a confirmed OFFLINE through the same minute", async () => {
  const edge = await loadFresh();
  const fetchSpy = vi
    .spyOn(global, "fetch")
    .mockImplementation(async () => okResponse("OFFLINE"));
  await edge.getMaintenanceState();

  fetchSpy.mockRejectedValue(new Error("redis down"));
  nowMs += 20_000;
  await expect(edge.getMaintenanceState()).resolves.toMatchObject({
    phase: "OFFLINE",
  });
});

it("does not read a key Redis does not hold as OFF, nor ask twice", async () => {
  const edge = await loadFresh();
  const fetchSpy = vi
    .spyOn(global, "fetch")
    .mockImplementation(async () => okResponse(null));

  await expect(edge.getMaintenanceState()).resolves.toEqual({
    ...OFF,
    unreadable: true,
    unreadableCause: "absent",
  });
  expect(fetchSpy).toHaveBeenCalledTimes(1);
});

it("closes writes at once when a confirmed key goes missing, keeping the page it showed", async () => {
  const edge = await loadFresh();
  const fetchSpy = vi
    .spyOn(global, "fetch")
    .mockImplementation(async () => okResponse("OFF"));
  await edge.getMaintenanceState();

  fetchSpy.mockImplementation(async () => okResponse(null));
  nowMs += 20_000;
  await expect(edge.getMaintenanceState()).resolves.toEqual({
    ...OFF,
    unreadable: true,
    unreadableCause: "absent",
  });
});

it("accepts a read that takes 700 ms, and gives up on a hung Redis within 2 s", async () => {
  const edge = await loadFresh();
  const answerAfter = (ms: number) => (_url: unknown, init?: RequestInit) =>
    new Promise<Response>((resolve, reject) => {
      const timer = setTimeout(() => resolve(okResponse("OFF")), ms);
      init?.signal?.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(new Error("aborted"));
      });
    });
  const fetchSpy = vi
    .spyOn(global, "fetch")
    .mockImplementation(answerAfter(700) as typeof fetch);
  await expect(edge.getMaintenanceState()).resolves.toEqual(OFF);

  fetchSpy.mockClear().mockImplementation(answerAfter(30_000) as typeof fetch);
  nowMs += 16 * 60_000;
  const startedAt = performance.now();
  await expect(edge.getMaintenanceState()).resolves.toMatchObject({
    unreadable: true,
  });
  expect(performance.now() - startedAt).toBeLessThan(2_000);
  expect(fetchSpy).toHaveBeenCalledTimes(2);
});

it("retries a failed read once before giving up", async () => {
  const edge = await loadFresh();
  vi.spyOn(global, "fetch")
    .mockRejectedValueOnce(new Error("timeout"))
    .mockImplementation(async () => okResponse("OFF"));
  await expect(edge.getMaintenanceState()).resolves.toEqual(OFF);
});

it("fails closed when the isolate never read the state", async () => {
  const edge = await loadFresh();
  vi.spyOn(global, "fetch").mockRejectedValue(new Error("redis down"));
  await expect(edge.getMaintenanceState()).resolves.toMatchObject({
    phase: "OFF",
    unreadable: true,
  });
});

it("fails closed once the last confirmed state is older than 15 minutes", async () => {
  const edge = await loadFresh();
  const fetchSpy = vi
    .spyOn(global, "fetch")
    .mockImplementation(async () => okResponse("OFF"));
  await edge.getMaintenanceState();

  nowMs += 16 * 60_000;
  fetchSpy.mockRejectedValue(new Error("redis down"));
  await expect(edge.getMaintenanceState()).resolves.toMatchObject({
    unreadable: true,
  });
});

it("never serves the stale fallback past the 15-minute window from cache", async () => {
  const edge = await loadFresh();
  const fetchSpy = vi
    .spyOn(global, "fetch")
    .mockImplementation(async () => okResponse("OFF"));
  await edge.getMaintenanceState();

  // A failure 10 s before the window closes serves the fallback once...
  nowMs += 15 * 60_000 - 10_000;
  fetchSpy.mockRejectedValue(new Error("redis down"));
  await expect(edge.getMaintenanceState()).resolves.toEqual({
    ...OFF,
    unreadable: true,
    unreadableCause: "unreachable",
  });

  // ...and 20 s later the cached fallback has expired, so the read fails closed.
  nowMs += 20_000;
  await expect(edge.getMaintenanceState()).resolves.toMatchObject({
    unreadable: true,
  });
});
