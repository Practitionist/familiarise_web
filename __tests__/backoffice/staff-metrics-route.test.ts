/**
 * @vitest-environment node
 */

/**
 * The Metrics API. The period comes from `days` (7, 30 or 90; 7 when unset) and
 * anything else is refused; the per-person rows and the self-serve figures are
 * read only for a viewer who holds `systemJobs.manage`, so staff never get them.
 */

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));

const mockRole = vi.hoisted(() => ({ current: "STAFF" }));
vi.mock("../../lib/auth-helpers", () => ({
  requireBackofficeSurface: async () => ({
    session: { user: { id: "operator-1", role: mockRole.current } },
  }),
}));

const mockRead = vi.hoisted(() => vi.fn());
vi.mock("../../lib/backoffice/support-metrics", () => ({
  readSupportMetrics: (...args: unknown[]) => mockRead(...args),
}));

import { GET } from "../../app/api/staff/metrics/route";

const get = (query = "") =>
  GET(new NextRequest(`http://test/api/staff/metrics${query}`));

beforeEach(() => {
  mockRole.current = "STAFF";
  mockRead.mockReset();
  mockRead.mockImplementation(async function (days: number) {
    return { period: { days } };
  });
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

it("reads the last 7 days when no period is named", async () => {
  const res = await get();
  expect(res.status).toBe(200);
  expect(mockRead).toHaveBeenCalledWith(7, expect.any(Object));
  expect(await res.json()).toEqual({ period: { days: 7 } });
});

it.each([7, 30, 90])("reads the %i-day period the URL names", async (days) => {
  expect((await get(`?days=${days}`)).status).toBe(200);
  expect(mockRead).toHaveBeenCalledWith(days, expect.any(Object));
});

it.each(["45", "0", "abc", "7.5", ""])(
  "refuses the period %j without reading",
  async (days) => {
    const res = await get(`?days=${days}`);
    expect(res.status).toBe(400);
    expect(mockRead).not.toHaveBeenCalled();
  },
);

it("reads team figures only for staff", async () => {
  await get();
  expect(mockRead).toHaveBeenCalledWith(7, {
    selfServe: false,
    byPerson: false,
  });
});

it("also reads the per-person rows and the self-serve figures for an admin", async () => {
  mockRole.current = "ADMIN";
  await get("?days=30");
  expect(mockRead).toHaveBeenCalledWith(30, {
    selfServe: true,
    byPerson: true,
  });
});

it("reads team figures only for a role it does not know", async () => {
  mockRole.current = "SOMETHING_ELSE";
  await get();
  expect(mockRead).toHaveBeenCalledWith(7, {
    selfServe: false,
    byPerson: false,
  });
});

it("answers 500 when the read fails", async () => {
  mockRead.mockRejectedValue(new Error("read failed"));
  const res = await get();
  expect(res.status).toBe(500);
  expect(await res.json()).toEqual({ error: "Failed to load metrics" });
});
