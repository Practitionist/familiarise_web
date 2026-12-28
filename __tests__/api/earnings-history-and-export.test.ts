/**
 * @vitest-environment node
 */

/**
 * The two routes behind the Earnings page's older rows and its CSV: each asks
 * for the signed-in expert's own personal earnings only, follows the page
 * cursor, and the CSV ends with the TDS records. The queries themselves run on
 * real Postgres in `__tests__/db/earnings-full-history.db.test.ts`.
 */
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { NextRequest, NextResponse } from "next/server";

vi.mock("server-only", () => ({}));
vi.mock("../../lib/auth-server", () => ({ getSession: vi.fn() }));
vi.mock("../../lib/rate-limit", () => ({
  applyRateLimit: vi.fn(),
  earningsExportLimiter: {},
}));
vi.mock("../../lib/payments/payouts", async () => ({
  ...(await vi.importActual<typeof import("../../lib/payments/payouts")>(
    "../../lib/payments/payouts",
  )),
  getExpertEarningsAfter: vi.fn(),
}));
vi.mock("../../lib/data/expert-earnings-analytics", async () => ({
  ...(await vi.importActual<
    typeof import("../../lib/data/expert-earnings-analytics")
  >("../../lib/data/expert-earnings-analytics")),
  readExpertTdsRecords: vi.fn(),
}));

import { GET as history } from "@/app/api/expert/earnings/history/route";
import { GET as exportCsv } from "@/app/api/expert/earnings/export/route";
import { getSession } from "@/lib/auth-server";
import { downloadCsv } from "@/lib/csv/download-csv";
import { readExpertTdsRecords } from "@/lib/data/expert-earnings-analytics";
import { getExpertEarningsAfter } from "@/lib/payments/payouts";
import { applyRateLimit } from "@/lib/rate-limit";

const session = getSession as Mock;
const limit = applyRateLimit as Mock;
const findEarnings = getExpertEarningsAfter as Mock;
const findTds = readExpertTdsRecords as Mock;

const uuid = (n: number) =>
  `00000000-0000-7000-8000-${String(n).padStart(12, "0")}`;

/** A row as `getExpertEarningsAfter` returns it. */
const earning = (n: number, over: Record<string, unknown> = {}) => ({
  id: uuid(n),
  expertProfileId: "ep1",
  paymentId: uuid(n),
  payoutId: null,
  grossAmountPaise: 100_000,
  platformFeePaise: 20_000,
  expertSharePaise: 80_000,
  refundedSharePaise: 0,
  role: "OWNER",
  shareBps: 10_000,
  cycleOrdinal: null,
  status: "READY",
  holdUntilAt: null,
  paidAt: null,
  preHoldStatus: null,
  releasedFromPayoutId: null,
  createdAt: new Date(Date.UTC(2026, 5, 1) + n * 60_000),
  updatedAt: new Date("2026-06-01T00:00:00Z"),
  payment: {
    id: uuid(n),
    amountPaise: 118_000,
    originalAmountPaise: 100_000,
    createdAt: new Date("2026-06-01T00:00:00Z"),
    paymentMethod: "CARD",
    organizationId: null,
    organization: null,
    legs: [{ source: "CARD" }],
    attributionSource: "MARKETPLACE",
    platformFeeBps: 2000,
    appointment: {
      id: uuid(n),
      appointmentType: "CONSULTATION",
      consultation: { consultationPlan: { title: `Plan ${n}` } },
      mentorship: null,
      trial: null,
      webinar: null,
      class: null,
    },
  },
  payout: null,
  holds: [],
  ...over,
});
type Row = ReturnType<typeof earning>;

const tds = (over: Record<string, unknown> = {}) => ({
  id: uuid(900),
  financialYear: "2026-27",
  quarter: 1,
  cumulativeAmountCreditedPaise: 5_000_000,
  tdsAmountPaise: 5_000,
  tdsRateBps: 10,
  tdsSection: "194O",
  payoutId: uuid(901),
  isReversal: false,
  isReportedInForm26Q: false,
  form26QFilingDate: null,
  challanNumber: null,
  certificateNumber: null,
  ackNumber: null,
  createdAt: new Date("2026-06-20T00:00:00Z"),
  ...over,
});

type Cursor = { createdAt: Date; id: string };

/** Hands `rows` out in the order given, `take` at a time, after the cursor's row. */
function store(rows: Row[], records: ReturnType<typeof tds>[] = []) {
  findEarnings.mockImplementation(
    async (_where: unknown, cursor: Cursor | null, take: number) => {
      const from = cursor ? rows.findIndex((r) => r.id === cursor.id) + 1 : 0;
      const page = rows.slice(from, from + take);
      const last = page.at(-1);
      return {
        rows: page,
        nextCursor:
          from + take < rows.length && last
            ? { createdAt: last.createdAt, id: last.id }
            : null,
      };
    },
  );
  findTds.mockResolvedValue(records);
}

const get = (path: string) => new NextRequest(`http://test${path}`);
const HISTORY = "/api/expert/earnings/history";
const EXPORT = "/api/expert/earnings/export";

beforeEach(() => {
  session.mockResolvedValue({ user: { id: "u1", expertProfileId: "ep1" } });
  limit.mockResolvedValue(null);
  store([]);
});

it.each([
  ["history", history, `${HISTORY}?bucket=AVAILABLE`],
  ["export", exportCsv, EXPORT],
])(
  "%s refuses a visitor and a user with no expert profile",
  async (_name, route, path) => {
    session.mockResolvedValue(null);
    expect((await route(get(path))).status).toBe(401);
    session.mockResolvedValue({ user: { id: "u2" } });
    expect((await route(get(path))).status).toBe(404);
    expect(findEarnings).not.toHaveBeenCalled();
  },
);

describe("history", () => {
  const cursor = `createdAt=2026-12-01T00:00:00.000Z&id=${uuid(99)}`;

  it.each([
    "bucket=AVAILABLE",
    `bucket=PAID_OUT&${cursor}`,
    `bucket=AVAILABLE&${cursor}&limit=101`,
    `bucket=AVAILABLE&createdAt=yesterday&id=${uuid(1)}`,
    "bucket=AVAILABLE&createdAt=2026-12-01T00:00:00.000Z&id=e1",
  ])("answers 400 to %s", async (query) => {
    expect((await history(get(`${HISTORY}?${query}`))).status).toBe(400);
  });

  it("asks for the session's own personal rows of one bucket, after the cursor", async () => {
    const res = await history(
      get(`${HISTORY}?bucket=AVAILABLE&${cursor}&limit=1`),
    );
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(findEarnings).toHaveBeenCalledWith(
      {
        expertProfileId: "ep1",
        payment: { organizationId: null },
        status: { in: ["READY", "BATCHED"] },
      },
      { createdAt: new Date("2026-12-01T00:00:00.000Z"), id: uuid(99) },
      1,
    );
  });

  it("answers the row shape the Earnings page reads", async () => {
    store([earning(1)]);
    const { rows, nextCursor } = await (
      await history(get(`${HISTORY}?bucket=AVAILABLE&${cursor}`))
    ).json();
    expect(nextCursor).toBeNull();
    expect(rows[0]).toMatchObject({
      title: "Plan 1",
      sponsorOrgName: null,
      currency: "INR",
      expertSharePaise: 80_000,
    });
  });
});

describe("export", () => {
  const HEADER =
    "Record Type,Financial Year,Quarter,Date,Reference ID,Title / Section,Attribution / Filing Status,Gross Amount (INR),Platform Fee (INR),Net Expert Share (INR),FY Cumulative Credited (INR),TDS Deducted (INR),TDS Rate (%),Form 16A (Form 131) / Challan,Earning Status,Refunded Share (INR)";
  const TDS_LINE = `TDS_DEDUCTION,2026-27,Q1,20 Jun 2026,${uuid(901)},194-O,Pending Form 26Q (Form 140),,,,50000.00,50.00,0.10,,,`;

  /** Newest first, as the read answers. */
  const many = (count: number) =>
    Array.from({ length: count }, (_, i) => earning(count - i));

  async function lines(query = "") {
    const res = await exportCsv(get(`${EXPORT}${query}`));
    expect(res.status).toBe(200);
    const bytes = Buffer.from(await res.arrayBuffer());
    // The byte-order mark Excel needs, once, at the start.
    expect(bytes.subarray(0, 3)).toEqual(Buffer.from([0xef, 0xbb, 0xbf]));
    const [header, ...rest] = bytes
      .subarray(3)
      .toString("utf8")
      .trimEnd()
      .split("\n");
    expect(header).toBe(HEADER);
    return rest;
  }

  it.each([500, 501, 1001])(
    "writes all %i earnings once, newest first, then the TDS record",
    async (count) => {
      store(many(count), [tds()]);
      const body = await lines();
      expect(body).toHaveLength(count + 1);
      expect(body.slice(0, -1).map((l) => l.split(",")[4])).toEqual(
        Array.from({ length: count }, (_, i) => uuid(count - i)),
      );
      expect(body.at(-1)).toBe(TDS_LINE);
      expect(findTds).toHaveBeenCalledTimes(1);
    },
  );

  it("writes one earning in the page's words", async () => {
    store([earning(1)]);
    expect(await lines()).toEqual([
      `EARNING,2026-27,Q1,1 Jun 2026,${uuid(1)},Plan 1,Marketplace (20%),1000.00,200.00,800.00,,,,,Ready for payout,0.00`,
    ]);
  });

  it("says what was refunded, so the file adds up to the page", async () => {
    store([
      earning(2, { status: "REFUNDED", refundedSharePaise: 80_000 }),
      earning(1, { refundedSharePaise: 30_000 }),
    ]);
    expect((await lines()).map((l) => l.split(",").slice(-2))).toEqual([
      ["Refunded", "800.00"],
      ["Ready for payout", "300.00"],
    ]);
  });

  it("writes the TDS records of an expert with no earnings, and the header alone for neither", async () => {
    store([], [tds()]);
    expect(await lines()).toEqual([TDS_LINE]);
    store([]);
    expect(await lines()).toEqual([]);
  });

  it("shows a title that starts a formula as text", async () => {
    const row = earning(1);
    row.payment.appointment.consultation.consultationPlan.title =
      '=HYPERLINK("http://x")';
    store([row]);
    expect((await lines())[0]).toContain(`,"'=HYPERLINK(""http://x"")",`);
  });

  it.each([
    [
      "an earnings read",
      () => findEarnings.mockRejectedValue(new Error("timeout")),
    ],
    [
      "a TDS read after the earnings",
      () => findTds.mockRejectedValue(new Error("timeout")),
    ],
  ])(
    "%s that fails answers 500, so the browser saves nothing",
    async (_name, fail) => {
      store(many(3), [tds()]);
      fail();
      // A status, not a broken body: a host may end a broken stream as a complete 200.
      expect((await exportCsv(get(EXPORT))).status).toBe(500);
      const originalFetch = global.fetch;
      const link = { click: vi.fn() };
      const save = vi
        .spyOn(URL, "createObjectURL")
        .mockReturnValue("blob:export");
      Object.assign(global, {
        document: { createElement: () => link },
        fetch: (url: string) => exportCsv(get(url)),
      });
      try {
        await expect(downloadCsv(EXPORT)).rejects.toThrow();
        expect(save).not.toHaveBeenCalled();
        expect(link.click).not.toHaveBeenCalled();
      } finally {
        global.fetch = originalFetch;
        Reflect.deleteProperty(global, "document");
        save.mockRestore();
      }
    },
  );

  it("names the file by its year, refuses a year that is not one, and is rate limited", async () => {
    const named = async (query: string) =>
      (await exportCsv(get(`${EXPORT}${query}`))).headers.get(
        "Content-Disposition",
      );
    expect(await named("?fy=2026-27")).toBe(
      'attachment; filename="familiarise-earnings-tds-2026-27.csv"',
    );
    expect(await named("")).toBe(
      'attachment; filename="familiarise-earnings-tds-all-years.csv"',
    );
    for (const fy of ["2026", "2026-28", ""]) {
      expect((await exportCsv(get(`${EXPORT}?fy=${fy}`))).status).toBe(400);
    }
    limit.mockResolvedValue(NextResponse.json({}, { status: 429 }));
    expect((await exportCsv(get(EXPORT))).status).toBe(429);
  });
});
