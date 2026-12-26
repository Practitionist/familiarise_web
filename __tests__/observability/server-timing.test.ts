/**
 * @vitest-environment node
 */
import { describe, expect, it } from "vitest";

import {
  APP_TIMING_HEADER,
  recordDbOperation,
  reportServerWork,
  startServerWork,
  withServerTiming,
} from "@/lib/observability/server-timing";

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** The database entry of a timed answer: how many operations, and their wall time. */
async function dbTimingOf(handler: () => Promise<unknown>) {
  const response = await withServerTiming(async () => {
    await handler();
    return new Response("ok");
  });
  const entry = /app-db;dur=([\d.]+);desc="(\d+) operations"/.exec(
    response.headers.get(APP_TIMING_HEADER) ?? "",
  );
  return { ms: Number(entry?.[1]), operations: Number(entry?.[2]) };
}

describe("server timing", () => {
  it("calls only the first timing an instance reports cold", () => {
    expect(reportServerWork(startServerWork())).toContain("desc=cold");
    expect(reportServerWork(startServerWork())).toContain("desc=warm");
  });

  it("counts overlapping operations once in wall time, and sequential ones in full", async () => {
    const overlapping = await dbTimingOf(() =>
      Promise.all([
        recordDbOperation(() => wait(60)),
        recordDbOperation(() => wait(60)),
      ]),
    );
    const sequential = await dbTimingOf(async () => {
      await recordDbOperation(() => wait(60));
      await recordDbOperation(() => wait(60));
    });

    expect(overlapping.operations).toBe(2);
    expect(sequential.operations).toBe(2);
    expect(overlapping.ms).toBeLessThan(sequential.ms);
    expect(sequential.ms).toBeGreaterThanOrEqual(110);
  });

  it("counts a query that is still running when the timing is written", async () => {
    let finish = () => {};
    let running: Promise<void> | undefined;
    const timing = await dbTimingOf(async () => {
      running = recordDbOperation(() => new Promise<void>((r) => (finish = r)));
      await wait(30);
    });
    expect(timing.ms).toBeGreaterThanOrEqual(25);
    finish();
    await running;
  });

  it("counts a failed operation and passes its error on", async () => {
    const timing = await dbTimingOf(() =>
      expect(
        recordDbOperation(() => Promise.reject(new Error("down"))),
      ).rejects.toThrow("down"),
    );
    expect(timing.operations).toBe(1);
  });

  it("keeps two concurrent requests apart", async () => {
    const reads = (count: number) => async () => {
      for (let i = 0; i < count; i++) await recordDbOperation(() => wait(1));
    };
    const [one, three] = await Promise.all([
      dbTimingOf(reads(1)),
      dbTimingOf(reads(3)),
    ]);
    expect(one.operations).toBe(1);
    expect(three.operations).toBe(3);
  });

  it("leaves the handler's own headers alone", async () => {
    const response = await withServerTiming(
      async () => new Response("ok", { headers: { "Server-Timing": "x" } }),
    );
    expect(response.headers.get("Server-Timing")).toBe("x");
    expect(response.headers.get(APP_TIMING_HEADER)).toMatch(/^app-instance;/);
  });

  it("puts no timing on a refusal, so its cost says nothing about its reason", async () => {
    const response = await withServerTiming(
      async () => new Response("no", { status: 403 }),
    );
    expect(response.headers.get(APP_TIMING_HEADER)).toBeNull();
  });

  it("passes an operation's result through outside a timed request", async () => {
    await expect(recordDbOperation(async () => 7)).resolves.toBe(7);
  });
});
