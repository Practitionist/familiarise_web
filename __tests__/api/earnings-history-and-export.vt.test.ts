/**
 * @vitest-environment node
 */

/**
 * The two reads behind the Earnings page's older rows and its CSV: each answers
 * the signed-in expert's own personal earnings only, pages by (createdAt, id)
 * with no row skipped or repeated, and the CSV ends with the TDS records.
 */
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { NextRequest, NextResponse } from "next/server";

vi.mock("server-only", () => ({}));
vi.mock("../../lib/auth-server", () => ({ getSession: vi.fn() }));
vi.mock("../../lib/rate-limit", () => ({
  applyRateLimit: vi.fn(),
  earningsExportLimiter: {},
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    expertEarnings: { findMany: vi.fn() },
    tDSRecord: { findMany: vi.fn() },
  },
}));

import { GET as history } from "@/app/api/consultant/earnings/history/route";
import { GET as exportCsv } from "@/app/api/consultant/earnings/export/route";
import { getSession } from "@/lib/auth-server";
import { downloadCsv } from "@/lib/csv/download-csv";
import prisma from "@/lib/prisma";
import { applyRateLimit } from "@/lib/rate-limit";

const session = getSession as Mock;
const limit = applyRateLimit as Mock;
const findEarnings = prisma.expertEarnings.findMany as Mock;
const findTds = prisma.tDSRecord.findMany as Mock;

const uuid = (n: number) =>
  `00000000-0000-7000-8000-${String(n).padStart(12, "0")}`;

/** A row as `CONSULTANT_EARNING_INCLUDE` returns it. */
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

/** The operators these two reads use, so the table answers the `where` they send. */
function matches(value: unknown, where: unknown): boolean {
  if (where === undefined) return true;
  if (where instanceof Date) {
    return value instanceof Date && value.getTime() === where.getTime();
  }
  if (where === null || typeof where !== "object") return value === where;
  return Object.entries(where).every(([key, rule]) => {
    switch (key) {
      case "AND":
        return (rule as unknown[]).every((r) => matches(value, r));
      case "OR":
        return (rule as unknown[]).some((r) => matches(value, r));
      case "in":
        return (rule as unknown[]).includes(value);
      case "lt":
        return (value as Date | string) < (rule as Date | string);
      case "gte":
        return (value as Date | string) >= (rule as Date | string);
      default:
        return matches((value as Record<string, unknown>)[key], rule);
    }
  });
}

function store(rows: Row[], records: ReturnType<typeof tds>[] = []) {
  findEarnings.mockImplementation(async ({ where, take, orderBy }) => {
    expect(orderBy).toEqual([{ createdAt: "desc" }, { id: "desc" }]);
    return rows
      .filter((r) => matches(r, where))
      .sort(
        (a, b) =>
          b.createdAt.getTime() - a.createdAt.getTime() ||
          (a.id < b.id ? 1 : -1),
      )
      .slice(0, take);
  });
  findTds.mockImplementation(async ({ where }) =>
    records.filter((r) => matches({ ...r, expertProfileId: "ep1" }, where)),
  );
}

const get = (path: string) => new NextRequest(`http://test${path}`);
const HISTORY = "/api/consultant/earnings/history";
const EXPORT = "/api/consultant/earnings/export";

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
  const cursor = `createdAt=2026-12-01T00:00:00.000Z&id=${uuid(1)}`;

  it.each([
    "bucket=AVAILABLE",
    `bucket=PAID_OUT&${cursor}`,
    `bucket=AVAILABLE&${cursor}&limit=101`,
    `bucket=AVAILABLE&createdAt=yesterday&id=${uuid(1)}`,
    "bucket=AVAILABLE&createdAt=2026-12-01T00:00:00.000Z&id=e1",
  ])("answers 400 to %s", async (query) => {
    expect((await history(get(`${HISTORY}?${query}`))).status).toBe(400);
  });

  it("pages the session's own personal rows in one bucket, through two rows of one instant", async () => {
    const tied = new Date("2026-06-01T01:00:00.000Z");
    store([
      earning(1),
      earning(2, { createdAt: tied }),
      earning(3, { createdAt: tied, status: "BATCHED" }),
      earning(4, { createdAt: tied }),
      earning(5, { createdAt: new Date("2026-06-02T00:00:00Z") }),
      earning(6, { status: "PENDING" }),
      earning(7, { expertProfileId: "ep2" }),
      earning(8, {
        payment: { ...earning(8).payment, organizationId: uuid(77) },
      }),
    ]);
    const seen: string[] = [];
    type Cursor = { createdAt: string; id: string };
    let next: Cursor | null = {
      createdAt: "2026-06-03T00:00:00.000Z",
      id: uuid(99),
    };
    while (next) {
      const params = new URLSearchParams({
        bucket: "AVAILABLE",
        limit: "1",
        ...next,
      });
      const res = await history(get(`${HISTORY}?${params}`));
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      const body: {
        rows: { id: string; title: string }[];
        nextCursor: Cursor | null;
      } = await res.json();
      seen.push(...body.rows.map((r) => r.id));
      next = body.nextCursor;
    }
    expect(seen).toEqual([5, 4, 3, 2, 1].map(uuid));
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
    "Record Type,Financial Year,Quarter,Date,Reference ID,Title / Section,Attribution / Filing Status,Gross Amount (INR),Platform Fee (INR),Net Consultant Share (INR),FY Cumulative Credited (INR),TDS Deducted (INR),TDS Rate (%),Form 16A (Form 131) / Challan";
  const TDS_LINE = `TDS_DEDUCTION,2026-27,Q1,20 Jun 2026,${uuid(901)},194-O,Pending Form 26Q (Form 140),,,,50000.00,50.00,0.10,`;

  const many = (count: number) =>
    Array.from({ length: count }, (_, i) => earning(i + 1));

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
      `EARNING,2026-27,Q1,1 Jun 2026,${uuid(1)},Plan 1,Marketplace (20%),1000.00,200.00,800.00,,,,`,
    ]);
  });

  it("writes the TDS records of an expert with no earnings, and the header alone for neither", async () => {
    store([], [tds()]);
    expect(await lines()).toEqual([TDS_LINE]);
    store([]);
    expect(await lines()).toEqual([]);
  });

  it("splits a financial year at 00:00 IST on 1 April, for both kinds of record", async () => {
    store(
      [
        earning(1, { createdAt: new Date("2026-03-31T18:29:59.999Z") }),
        earning(2, { createdAt: new Date("2026-03-31T18:30:00.000Z") }),
        earning(3, { createdAt: new Date("2027-03-31T18:29:59.999Z") }),
        earning(4, { createdAt: new Date("2027-03-31T18:30:00.000Z") }),
      ],
      [tds(), tds({ financialYear: "2025-26", quarter: 4 })],
    );
    const body = await lines("?fy=2026-27");
    expect(body.map((l) => l.split(",").slice(0, 4).join(","))).toEqual([
      "EARNING,2026-27,Q4,31 Mar 2027",
      "EARNING,2026-27,Q1,1 Apr 2026",
      "TDS_DEDUCTION,2026-27,Q1,20 Jun 2026",
    ]);
    expect(await lines()).toHaveLength(6);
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
    "%s that fails breaks off the download, so the browser saves nothing",
    async (_name, fail) => {
      store(many(3), [tds()]);
      fail();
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
