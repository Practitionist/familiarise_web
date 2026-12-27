/**
 * @vitest-environment node
 */

/**
 * Money screens count days in India time, whatever zone the code runs in: the
 * TDS financial year and filing date, and the incident window an operator
 * types. Run under TZ=UTC and TZ=America/Los_Angeles.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("../../lib/auth-helpers", () => ({
  requireBackofficeSurface: async () => ({
    session: { user: { id: "admin-1", role: "ADMIN" } },
  }),
}));
vi.mock("../../lib/feature-flags", () => ({ ENABLE_TDS_ADMIN_VIEW: true }));

type Door = {
  run: (
    tx: unknown,
    ctx: { body: unknown; actor: unknown },
  ) => Promise<unknown>;
};
vi.mock("../../lib/backoffice/ops-action-log", () => {
  const doors: unknown[] = [];
  return {
    doors,
    withOpsAction: (...args: unknown[]) => {
      doors.push(args[3]);
      return vi.fn();
    },
  };
});

vi.mock("../../lib/prisma", () => ({ __esModule: true, default: {} }));

import { POST as tdsPost } from "../../app/api/admin/tds/route";
import { getCurrentFY } from "../../lib/backoffice/tds-schemas";
import { incidentWindowBody } from "../../components/dashboard/backoffice/system-health/IncidentsTab";
import { istDateKey, istFilingDate } from "../../lib/compliance/ist-period";

void tdsPost;
const mockDoors = (
  (await import("../../lib/backoffice/ops-action-log")) as unknown as {
    doors: Door[];
  }
).doors;
/** 00:30 IST on 1 April 2026, which is still 31 March in UTC and Los Angeles. */
const EARLY_APRIL_FIRST = new Date("2026-03-31T19:00:00.000Z");

afterEach(() => vi.useRealTimers());

describe("TDS", () => {
  it.each([
    ["2026-03-31T18:29:00.000Z", "2025-26"],
    ["2026-03-31T18:30:00.000Z", "2026-27"],
    ["2026-04-01T00:00:00.000Z", "2026-27"],
  ])("at %s the default financial year is %s", (at, fy) => {
    vi.useFakeTimers().setSystemTime(new Date(at));
    expect(getCurrentFY()).toBe(fy);
  });

  it("defaults the filing date to today in India", () => {
    expect(istDateKey(EARLY_APRIL_FIRST)).toBe("2026-04-01");
  });

  it("records a filing dated today in India as that calendar day, in its first 5.5 hours", async () => {
    vi.useFakeTimers().setSystemTime(EARLY_APRIL_FIRST);
    const updateMany = vi.fn(async function (_args: unknown) {
      return { count: 3 };
    });
    const tx = { tDSRecord: { count: async () => 3, updateMany } };
    await mockDoors[0].run(tx, {
      body: {
        financialYear: "2025-26",
        quarter: 4,
        filingDate: "2026-04-01",
        isReportedInForm26Q: true,
        reason: "Filed the Q4 return on TRACES",
      },
      actor: { userId: "admin-1", role: "ADMIN" },
    });
    expect(updateMany.mock.calls[0][0]).toMatchObject({
      data: {
        isReportedInForm26Q: true,
        form26QFilingDate: new Date("2026-04-01T00:00:00.000Z"),
      },
    });
  });

  it("refuses a filing date after today in India, and a day that does not exist", () => {
    expect(istFilingDate("2026-04-02", EARLY_APRIL_FIRST)).toBeNull();
    expect(istFilingDate("2026-02-30", EARLY_APRIL_FIRST)).toBeNull();
    expect(istFilingDate("2026-04-01T00:00", EARLY_APRIL_FIRST)).toBeNull();
    expect(istFilingDate("2026-03-15", EARLY_APRIL_FIRST)?.toISOString()).toBe(
      "2026-03-15T00:00:00.000Z",
    );
  });
});

it("reads a typed incident window as India time", () => {
  expect(incidentWindowBody("2026-11-17T09:00", "2026-11-17T10:30")).toEqual({
    startsAt: "2026-11-17T03:30:00.000Z",
    endsAt: "2026-11-17T05:00:00.000Z",
  });
  expect(incidentWindowBody("2026-11-17T09:00", "")).toBeNull();
});
