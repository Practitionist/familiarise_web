/**
 * @jest-environment node
 */

// Invariant: every page and API response middleware handles carries its own
// timing, so edge latency is readable from the browser and Netlify's request log.

const fresh = jest.fn();
jest.mock("../../lib/maintenance-edge", () => ({
  ...jest.requireActual("../../lib/maintenance-edge"),
  getMaintenanceState: () => fresh(),
}));
jest.mock("../../lib/rate-limit", () => ({
  applyRateLimit: async () => null,
  getClientIp: () => "203.0.113.1",
  isBypassableIp: () => false,
}));

import { NextRequest } from "next/server";
import { middleware } from "../../middleware";

const OFF = {
  phase: "OFF",
  reason: null,
  estimatedEnd: null,
  bypassSecret: null,
};

const TIMING =
  /^mw-maintenance;dur=\d+\.\d, mw-total;dur=\d+\.\d, mw-isolate;desc=(cold|warm)$/;

it("stamps a cold isolate on the first request and warm after", async () => {
  fresh.mockResolvedValue(OFF);

  const first = await middleware(new NextRequest("http://localhost/"));
  const second = await middleware(new NextRequest("http://localhost/about"));

  expect(first.headers.get("Server-Timing")).toMatch(TIMING);
  expect(first.headers.get("Server-Timing")).toContain("desc=cold");
  expect(second.headers.get("Server-Timing")).toContain("desc=warm");
});

it("times the maintenance read when it is slow", async () => {
  fresh.mockImplementation(
    () => new Promise((resolve) => setTimeout(() => resolve(OFF), 30)),
  );

  const res = await middleware(new NextRequest("http://localhost/"));
  const header = res.headers.get("Server-Timing") ?? "";
  const maintenanceMs = Number(/mw-maintenance;dur=([\d.]+)/.exec(header)?.[1]);
  const totalMs = Number(/mw-total;dur=([\d.]+)/.exec(header)?.[1]);

  expect(maintenanceMs).toBeGreaterThanOrEqual(25);
  expect(totalMs).toBeGreaterThanOrEqual(maintenanceMs);
});

it("stamps the maintenance response itself", async () => {
  fresh.mockResolvedValue({ ...OFF, phase: "OFFLINE" });

  const res = await middleware(new NextRequest("http://localhost/explore"));

  expect(res.headers.get("Server-Timing")).toMatch(TIMING);
});

it("leaves static assets untouched", async () => {
  const res = await middleware(
    new NextRequest("http://localhost/_next/static/chunk.js"),
  );

  expect(res.headers.get("Server-Timing")).toBeNull();
});
