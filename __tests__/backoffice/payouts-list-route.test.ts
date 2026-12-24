/**
 * @vitest-environment node
 */

/**
 * The payouts list route: the status group, search and India-day range each
 * become the `where` the page and its count share, and `format=csv` exports
 * that same filtered list without paging.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { PayoutStatus } from "@prisma/client";
import { NextRequest } from "next/server";

import {
  CSV_EXPORT_ROW_CAP,
  CSV_EXPORT_TRUNCATED_HEADER,
} from "../../lib/backoffice/csv-export";
import {
  DEFAULT_PAYOUT_GROUP,
  PAYOUT_GROUP_STATUSES,
  PAYOUT_STATUS_GROUPS,
} from "../../lib/backoffice/payout-status-groups";

const mockFindMany = vi.hoisted(() => vi.fn());
const mockCount = vi.hoisted(() => vi.fn());

vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("../../lib/auth-helpers", () => ({
  requireBackofficeSurface: async () => ({
    session: { user: { id: "op-1", role: "STAFF" } },
  }),
}));
vi.mock("../../lib/payments/payouts", () => ({
  getPayoutStats: async () => ({}),
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    expertPayout: {
      findMany: (...a: unknown[]) => mockFindMany(...a),
      count: (...a: unknown[]) => mockCount(...a),
    },
    // A CSV export writes its audit row here before it answers the file.
    opsActionLog: { create: async () => ({ id: "export-audit" }) },
  },
}));

import { GET } from "../../app/api/admin/payouts/route";
import { payoutListWhere } from "../../lib/api/operators/payouts";

const PAYOUT_ID = "0199a1b2-0000-7000-8000-0000000000aa";

/** A whole row, as a database that ignored the select would return it. */
const row = (overrides: Record<string, unknown> = {}) => ({
  id: PAYOUT_ID,
  expertProfileId: "profile-1",
  expertProfile: {
    id: "profile-1",
    userId: "user-1",
    user: { name: "Asha Rao", email: "asha@example.test" },
  },
  amountPaise: 1_250_050,
  status: "FAILED",
  method: "BANK_TRANSFER",
  provider: "RAZORPAY",
  batchId: "batch-1",
  isInstant: false,
  _count: { earnings: 3 },
  approvedAt: new Date("2026-12-08T05:00:00.000Z"),
  approvedBy: "admin-1",
  processedAt: null,
  failureReason: "Beneficiary account closed",
  gatewayUtr: null,
  createdAt: new Date("2026-12-08T04:00:00.000Z"),
  mustPayByAt: null,
  idempotencyKey: "payout_profile-1_batch-1",
  debitAccountHash: "secret-hash",
  ...overrides,
});

const get = (query: string) =>
  GET(new NextRequest(`http://test/api/admin/payouts${query}`));

const listWhere = () => mockFindMany.mock.calls.at(-1)?.[0].where;

beforeEach(() => {
  vi.clearAllMocks();
  mockFindMany.mockResolvedValue([]);
  mockCount.mockResolvedValue(0);
});

describe("status groups", () => {
  it("puts every stored payout status in exactly one group", () => {
    for (const status of Object.values(PayoutStatus)) {
      const holding = PAYOUT_STATUS_GROUPS.filter((group) =>
        PAYOUT_GROUP_STATUSES[group].includes(status),
      );
      expect(holding).toHaveLength(1);
    }
    const grouped = PAYOUT_STATUS_GROUPS.flatMap(
      (group) => PAYOUT_GROUP_STATUSES[group],
    );
    expect(grouped).toHaveLength(Object.values(PayoutStatus).length);
  });

  it("opens the list on the set the Payouts badge counts", () => {
    expect(payoutListWhere({ group: DEFAULT_PAYOUT_GROUP })).toEqual(
      payoutListWhere({ status: "PENDING" }),
    );
    expect(payoutListWhere({ status: "PENDING" })).toEqual({
      status: "PENDING",
    });
  });

  it("filters the page and its count by the group's statuses", async () => {
    const res = await get("?group=failed&limit=20&offset=40");
    expect(res.status).toBe(200);
    const where = { status: { in: ["FAILED", "CANCELLED", "REVERSED"] } };
    expect(mockFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ where, take: 20, skip: 40 }),
    );
    expect(mockCount).toHaveBeenCalledWith({ where });
  });

  it.each([
    ["awaiting", { status: "PENDING" }],
    ["scheduled", { status: "APPROVED" }],
    ["in-flight", { status: "PROCESSING" }],
    ["paid", { status: "COMPLETED" }],
  ])("%s lists one stored status", async (group, where) => {
    await get(`?group=${group}`);
    expect(listWhere()).toEqual(where);
  });

  it("lists every status with no group, and refuses an unknown one", async () => {
    await get("");
    expect(listWhere()).toEqual({});
    mockFindMany.mockClear();
    const res = await get("?group=sent");
    expect(res.status).toBe(400);
    expect(mockFindMany).not.toHaveBeenCalled();
  });
});

describe("search", () => {
  it("matches a gateway payout id exactly", async () => {
    await get("?search=pout_Q1w2e3r4t5y6u7");
    expect(listWhere()).toEqual({
      AND: [{ providerPayoutId: "pout_Q1w2e3r4t5y6u7" }],
    });
  });

  it("matches the payout's own id exactly", async () => {
    await get(`?search=${PAYOUT_ID}`);
    expect(listWhere()).toEqual({ AND: [{ id: PAYOUT_ID }] });
  });

  it("reads anything else as a whole bank reference, or part of the expert's name or email", async () => {
    await get("?group=paid&search=HDFCN52026120912345");
    expect(listWhere()).toEqual({
      status: "COMPLETED",
      AND: [
        {
          OR: [
            {
              gatewayUtr: {
                equals: "HDFCN52026120912345",
                mode: "insensitive",
              },
            },
            {
              expertProfile: {
                user: {
                  OR: [
                    {
                      name: {
                        contains: "HDFCN52026120912345",
                        mode: "insensitive",
                      },
                    },
                    {
                      email: {
                        contains: "HDFCN52026120912345",
                        mode: "insensitive",
                      },
                    },
                  ],
                },
              },
            },
          ],
        },
      ],
    });
  });
});

describe("day range", () => {
  const DAYS = {
    gte: new Date("2026-11-30T18:30:00.000Z"),
    lt: new Date("2026-12-02T18:30:00.000Z"),
  };

  it("dates a payout that is not paid by the India day it was created", async () => {
    await get("?group=scheduled&from=2026-12-01&to=2026-12-02");
    expect(listWhere()).toEqual({ status: "APPROVED", createdAt: DAYS });
    await get("?group=failed&from=2026-12-01&to=2026-12-02");
    expect(listWhere()).toEqual({
      status: { in: ["FAILED", "CANCELLED", "REVERSED"] },
      createdAt: DAYS,
    });
  });

  it("dates a paid payout by the India day it was paid", async () => {
    await get("?group=paid&from=2026-12-01&to=2026-12-02");
    expect(listWhere()).toEqual({ status: "COMPLETED", processedAt: DAYS });
  });

  it("dates each row its own way when every status is listed", async () => {
    await get("?from=2026-12-01&to=2026-12-02");
    expect(listWhere()).toEqual({
      OR: [
        { status: "COMPLETED", processedAt: DAYS },
        { status: { not: "COMPLETED" }, createdAt: DAYS },
      ],
    });
  });

  it.each(["?from=2026-02-30", "?to=09-12-2026", "?from=today&format=csv"])(
    "refuses the malformed day in %s without reading",
    async (query) => {
      const res = await get(query);
      expect(res.status).toBe(400);
      expect(mockFindMany).not.toHaveBeenCalled();
      expect(mockCount).not.toHaveBeenCalled();
    },
  );
});

describe("a page", () => {
  it("sends the bank reference and the stored failure reason, and nothing the list does not name", async () => {
    mockFindMany.mockResolvedValue([row({ gatewayUtr: "UTR123" })]);
    mockCount.mockResolvedValue(1);
    const body = await (await get("?group=failed")).json();
    expect(body.payouts[0]).toMatchObject({
      id: PAYOUT_ID,
      consultantUserId: "user-1",
      consultantName: "Asha Rao",
      amountPaise: 1_250_050,
      status: "FAILED",
      failureReason: "Beneficiary account closed",
      gatewayUtr: "UTR123",
      earningsCount: 3,
    });
    expect(Object.keys(body.payouts[0])).not.toContain("idempotencyKey");
    expect(Object.keys(body.payouts[0])).not.toContain("debitAccountHash");
    expect(body.pagination).toEqual({
      total: 1,
      limit: 50,
      offset: 0,
      hasMore: false,
    });
  });
});

describe("format=csv", () => {
  const QUERY = "?group=failed&search=asha&from=2026-12-01&to=2026-12-02";

  it("exports the list's own filtered rows in its order, without paging or a count", async () => {
    await get(`${QUERY}&limit=20&offset=20`);
    const page = mockFindMany.mock.calls[0][0];
    vi.clearAllMocks();
    mockFindMany.mockResolvedValue([
      row({
        expertProfile: {
          id: "p",
          userId: "u",
          user: { name: "=cmd()", email: "x@example.test" },
        },
      }),
    ]);

    const res = await get(`${QUERY}&limit=20&offset=20&format=csv`);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("text/csv; charset=utf-8");
    expect(res.headers.get("Content-Disposition")).toMatch(
      /^attachment; filename="payouts-\d{4}-\d{2}-\d{2}\.csv"$/,
    );
    expect(res.headers.get(CSV_EXPORT_TRUNCATED_HEADER)).toBeNull();
    expect(mockCount).not.toHaveBeenCalled();

    const exported = mockFindMany.mock.calls[0][0];
    expect(exported.where).toEqual(page.where);
    expect(exported.orderBy).toEqual(page.orderBy);
    expect(exported.take).toBe(CSV_EXPORT_ROW_CAP + 1);
    expect(exported.skip).toBeUndefined();

    const [header, line] = (await res.text())
      .replace("\uFEFF", "")
      .split("\r\n");
    expect(header).toBe(
      "Created (IST),Approved (IST),Paid (IST),Expert name,Expert email,Amount,Currency,Status,Instant,Method,Gateway,Earnings,Pay by (IST),Failure reason,Bank reference (UTR),Payout ID",
    );
    // A name that starts a formula is exported as text.
    expect(line).toContain("'=cmd()");
    expect(line).toContain("12500.50");
    expect(line).toContain("Beneficiary account closed");
    expect(line.endsWith(PAYOUT_ID)).toBe(true);
    expect(line).not.toContain("secret-hash");
  });

  it("says so when the row cap cut the file short", async () => {
    mockFindMany.mockResolvedValue(
      Array.from({ length: CSV_EXPORT_ROW_CAP + 1 }, (_, i) =>
        row({ id: `payout-${i}` }),
      ),
    );
    const res = await get("?format=csv");
    expect(res.headers.get(CSV_EXPORT_TRUNCATED_HEADER)).toBe("1");
    const lines = (await res.text()).trimEnd().split("\r\n");
    expect(lines).toHaveLength(CSV_EXPORT_ROW_CAP + 1);
  });
});
