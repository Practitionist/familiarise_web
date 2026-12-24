/**
 * @vitest-environment node
 */
import { describe, expect, it } from "vitest";

import {
  APP_TIMING_HEADER,
  formatServerTiming,
  recordDbOperation,
  runServerWork,
  startServerWork,
  withServerTiming,
} from "@/lib/observability/server-timing";

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

describe("server timing", () => {
  it("calls only the first measured work on an instance cold", () => {
    expect(startServerWork().coldInstance).toBe(true);
    expect(startServerWork().coldInstance).toBe(false);
  });

  it("counts overlapping operations once in wall time, and sequential ones in full", async () => {
    const overlapping = startServerWork();
    await runServerWork(overlapping, () =>
      Promise.all([
        recordDbOperation(() => wait(60)),
        recordDbOperation(() => wait(60)),
      ]),
    );
    const sequential = startServerWork();
    await runServerWork(sequential, async () => {
      await recordDbOperation(() => wait(60));
      await recordDbOperation(() => wait(60));
    });

    expect(overlapping.dbOperations).toBe(2);
    expect(sequential.dbOperations).toBe(2);
    expect(overlapping.dbBusyMs).toBeLessThan(sequential.dbBusyMs);
    expect(sequential.dbBusyMs).toBeGreaterThanOrEqual(110);
  });

  it("closes the span of a failed operation and passes its error on", async () => {
    const work = startServerWork();
    await expect(
      runServerWork(work, () =>
        recordDbOperation(() => Promise.reject(new Error("down"))),
      ),
    ).rejects.toThrow("down");
    expect(work.dbInFlight).toBe(0);
  });

  it("keeps two concurrent requests apart", async () => {
    const handler = (operations: number) =>
      withServerTiming(async () => {
        for (let i = 0; i < operations; i++) {
          await recordDbOperation(() => wait(1));
        }
        return new Response("ok");
      });
    const [one, three] = await Promise.all([handler(1), handler(3)]);
    expect(one.headers.get(APP_TIMING_HEADER)).toContain('desc="1 operations"');
    expect(three.headers.get(APP_TIMING_HEADER)).toContain(
      'desc="3 operations"',
    );
  });

  it("leaves the handler's own headers alone", async () => {
    const response = await withServerTiming(
      async () => new Response("ok", { headers: { "Server-Timing": "x" } }),
    );
    expect(response.headers.get("Server-Timing")).toBe("x");
    expect(response.headers.get(APP_TIMING_HEADER)).toMatch(
      /^app-instance;desc=(cold|warm), app-uptime;dur=\d+, app-db;/,
    );
  });

  it("counts a query that is still running when the timing is written", async () => {
    const work = startServerWork();
    let finish = () => {};
    const running = runServerWork(work, () =>
      recordDbOperation(() => new Promise<void>((r) => (finish = r))),
    );
    await wait(30);
    const written = /app-db;dur=([\d.]+)/.exec(formatServerTiming(work))?.[1];
    expect(Number(written)).toBeGreaterThanOrEqual(25);
    expect(work.dbBusyMs).toBe(0);
    finish();
    await running;
  });

  it("puts no timing on a refusal, so its cost says nothing about its reason", async () => {
    const response = await withServerTiming(
      async () => new Response("no", { status: 403 }),
    );
    expect(response.headers.get(APP_TIMING_HEADER)).toBeNull();
  });

  it("runs an operation untouched outside a measured request", async () => {
    await expect(recordDbOperation(async () => 7)).resolves.toBe(7);
    expect(formatServerTiming(startServerWork())).toContain('"0 operations"');
  });
});
