/**
 * @vitest-environment node
 */

/**
 * The money lists' day range: `from` and `to` are India days, both inclusive;
 * a day that is not a real date is a 400; the CSV export honours the same
 * range; and a Home "Today" link opens its list on the predicate its figure
 * counted.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

import {
  istDayOf,
  istDayRange,
  readListDateRange,
  todayIstKey,
} from "../../lib/backoffice/list-date-range";
import {
  disputeListQuerySchema,
  disputeListWhere,
  paymentListQuerySchema,
  paymentListWhere,
  refundStatusDayWhere,
} from "../../lib/backoffice/money-list-filters";
import { todayListQuery } from "../../lib/backoffice/money-list-schemas";
import { OPEN_DISPUTE_WHERE } from "../../lib/backoffice/queue-predicates";
import { todayMoneyWhere } from "../../lib/backoffice/today-money";

const mockPrisma = vi.hoisted(() => ({
  payment: { findMany: vi.fn(), count: vi.fn() },
  refund: { findMany: vi.fn(), count: vi.fn() },
  dispute: { findMany: vi.fn(), count: vi.fn() },
  expertPayout: { findMany: vi.fn(), count: vi.fn() },
  user: { findMany: vi.fn() },
  // A CSV export writes its audit row here before it answers the file.
  opsActionLog: { create: vi.fn() },
}));

vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("../../lib/auth-helpers", () => ({
  requireBackofficeSurface: async () => ({
    session: { user: { id: "op-1", role: "ADMIN" } },
  }),
}));
vi.mock("../../lib/payments/payouts", () => ({
  getPayoutStats: async () => ({}),
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  get default() {
    return mockPrisma;
  },
}));

import { GET as getDisputes } from "../../app/api/admin/disputes/route";
import { GET as getPayments } from "../../app/api/admin/payments/route";
import { GET as getPayouts } from "../../app/api/admin/payouts/route";
import { GET as getRefunds } from "../../app/api/admin/refunds/route";
import { payoutListWhere } from "../../lib/api/operators/payouts";
import { adminPayoutsQuerySchema } from "../../schemas/payouts";

// 9 Dec 2026, 02:00 IST: the India day began at 18:30 UTC on the 8th.
const NOW = new Date("2026-12-08T20:30:00.000Z");
const TODAY = "2026-12-09";
const DAY = {
  gte: new Date("2026-12-08T18:30:00.000Z"),
  lt: new Date("2026-12-09T18:30:00.000Z"),
};

const call = (route: (r: NextRequest) => Promise<Response>, path: string) =>
  route(new NextRequest(`http://test${path}`));

/** A Home link's query, as the list page turns it into its list request. */
const linkParams = (query: string) => new URLSearchParams(query);

beforeEach(() => {
  vi.clearAllMocks();
  for (const model of [
    mockPrisma.payment,
    mockPrisma.refund,
    mockPrisma.dispute,
    mockPrisma.expertPayout,
  ]) {
    model.findMany.mockResolvedValue([]);
    model.count.mockResolvedValue(0);
  }
  mockPrisma.user.findMany.mockResolvedValue([]);
});

describe("India days", () => {
  it("covers a range from 00:00 IST of the first day to 00:00 IST after the last", () => {
    expect(istDayRange({ from: "2026-11-01", to: "2026-11-02" })).toEqual({
      gte: new Date("2026-10-31T18:30:00.000Z"),
      lt: new Date("2026-11-02T18:30:00.000Z"),
    });
    expect(istDayRange({ from: "2026-11-01" })).toEqual({
      gte: new Date("2026-10-31T18:30:00.000Z"),
    });
    expect(istDayRange({ to: "2026-11-01" })).toEqual({
      lt: new Date("2026-11-01T18:30:00.000Z"),
    });
    expect(istDayRange({})).toBeUndefined();
  });

  it("today's range is the range of today's key", () => {
    expect(todayIstKey(NOW)).toBe(TODAY);
    expect(istDayOf(NOW)).toEqual(DAY);
    expect(istDayRange({ from: TODAY, to: TODAY })).toEqual(DAY);
  });

  it("a page URL's malformed day is dropped, never sent", () => {
    expect(readListDateRange({ from: "2026-13-40", to: TODAY })).toEqual({
      from: undefined,
      to: TODAY,
    });
    expect(readListDateRange({ from: null, to: "yesterday" })).toEqual({
      from: undefined,
      to: undefined,
    });
  });
});

describe("a malformed day is a 400", () => {
  it.each([
    ["payments", getPayments, "/api/admin/payments?from=2026-02-30"],
    ["payments", getPayments, "/api/admin/payments?to=09-12-2026"],
    ["refunds", getRefunds, "/api/admin/refunds?from=today"],
    ["refunds", getRefunds, "/api/admin/refunds?to=2026-00-10"],
    ["disputes", getDisputes, "/api/admin/disputes?from=2026-1-1"],
    ["disputes", getDisputes, "/api/admin/disputes?to=tomorrow&format=csv"],
  ] as const)("%s: %s", async (name, route, path) => {
    const res = await call(route, path);
    expect(res.status).toBe(400);
    const model = {
      payments: "payment",
      refunds: "refund",
      disputes: "dispute",
    }[name] as "payment" | "refund" | "dispute";
    expect(mockPrisma[model].findMany).not.toHaveBeenCalled();
    expect(mockPrisma[model].count).not.toHaveBeenCalled();
  });
});

describe("payments", () => {
  it("filters by the day a payment was captured, or created when it has no capture time", async () => {
    await call(
      getPayments,
      "/api/admin/payments?from=2026-12-09&to=2026-12-09",
    );
    const where = {
      OR: [{ capturedAt: DAY }, { capturedAt: null, createdAt: DAY }],
    };
    expect(mockPrisma.payment.findMany.mock.calls[0][0].where).toEqual(where);
    expect(mockPrisma.payment.count).toHaveBeenCalledWith({ where });
  });

  it("keeps a fragment search and the day range apart, so neither OR replaces the other", async () => {
    await call(getPayments, "/api/admin/payments?search=Abc1&from=2026-12-09");
    const { where } = mockPrisma.payment.findMany.mock.calls[0][0];
    expect(where.OR).toEqual([
      { capturedAt: { gte: DAY.gte } },
      { capturedAt: null, createdAt: { gte: DAY.gte } },
    ]);
    expect(where.AND).toHaveLength(1);
    expect(where.AND[0].OR).toHaveLength(2);
  });

  it("splits by type on whose money paid the payment's legs and the booking's kind", () => {
    const where = (type: string) =>
      paymentListWhere(paymentListQuerySchema.parse({ type })).where;
    const orgSources = {
      source: { in: ["WALLET", "INVOICE_ACCRUAL", "LICENSE"] },
    };
    expect(where("org_funded")).toEqual({ legs: { some: orgSources } });
    expect(where("mentorship")).toEqual({
      legs: { none: orgSources },
      appointment: { appointmentType: "MENTORSHIP" },
    });
    expect(where("one_off")).toEqual({
      legs: { none: orgSources },
      NOT: { appointment: { appointmentType: "MENTORSHIP" } },
    });
  });

  it("answers 400 for a type it does not know, and for the gateway filter it no longer has", async () => {
    expect(
      (await call(getPayments, "/api/admin/payments?type=gift")).status,
    ).toBe(400);
    const res = await call(getPayments, "/api/admin/payments?gateway=STRIPE");
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      code: "REMOVED_PARAMETER",
      parameter: "gateway",
    });
    expect(mockPrisma.payment.findMany).not.toHaveBeenCalled();
  });
});

const ADMIN_ID = "0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";

describe("refunds", () => {
  it("filters by the day a refund was created, on the list and on its CSV", async () => {
    const query = "status=FAILED&from=2026-12-09&to=2026-12-09";
    await call(getRefunds, `/api/admin/refunds?${query}`);
    await call(getRefunds, `/api/admin/refunds?${query}&format=csv`);
    const [list, exported] = mockPrisma.refund.findMany.mock.calls.map(
      ([args]) => args.where,
    );
    expect(list).toEqual({ status: "FAILED", createdAt: DAY });
    expect(exported).toEqual(list);
  });

  it.each([
    ["rfnd_Q1w2e3", { refundId: "rfnd_Q1w2e3" }],
    ["pay_Q1w2e3", { payment: { gatewayPaymentId: "pay_Q1w2e3" } }],
    ["order_Q1w2e3", { payment: { paymentIntent: "order_Q1w2e3" } }],
    [
      "Priya@Example.test",
      {
        payment: {
          user: { email: { in: ["Priya@Example.test", "priya@example.test"] } },
        },
      },
    ],
  ])("finds a refund by %s, matched exactly", async (search, where) => {
    await call(
      getRefunds,
      `/api/admin/refunds?search=${encodeURIComponent(search)}`,
    );
    expect(mockPrisma.refund.findMany.mock.calls[0][0].where).toEqual(where);
    // An exact match counts without a cap.
    expect(mockPrisma.refund.count.mock.calls[0][0]).toEqual({ where });
  });

  it("names who started a refund in one read for the page, and its support case", async () => {
    const row = (id: string, metadata: unknown, caseRef: string | null) => ({
      id,
      refundId: `rfnd_${id}`,
      amountPaise: 50_000,
      status: "PENDING",
      reason: "admin refund: duplicate charge",
      paymentGateway: "RAZORPAY",
      createdAt: new Date("2026-12-09T04:00:00Z"),
      metadata,
      supportRecommendation: caseRef
        ? { case: { id: "case-1", referenceNumber: caseRef } }
        : null,
      payment: null,
    });
    mockPrisma.refund.findMany.mockResolvedValue([
      row("r1", { initiatedByUserId: ADMIN_ID, source: "app" }, null),
      row("r2", { initiatedByUserId: ADMIN_ID }, "FAM-2026-000042"),
      row("r3", { initiatedByUserId: null, gateway_error: "x" }, null),
      row("r4", null, null),
    ]);
    mockPrisma.user.findMany.mockResolvedValue([
      { id: ADMIN_ID, name: "Meera Iyer", email: "meera@example.test" },
    ]);
    const body = await (await call(getRefunds, "/api/admin/refunds")).json();
    expect(mockPrisma.user.findMany).toHaveBeenCalledTimes(1);
    expect(mockPrisma.user.findMany.mock.calls[0][0].where).toEqual({
      id: { in: [ADMIN_ID] },
    });
    expect(
      body.refunds.map(
        (r: { requestedBy: { name: string } | null }) =>
          r.requestedBy?.name ?? null,
      ),
    ).toEqual(["Meera Iyer", "Meera Iyer", null, null]);
    expect(body.refunds[1].supportCase).toEqual({
      id: "case-1",
      referenceNumber: "FAM-2026-000042",
    });
    expect(JSON.stringify(body)).not.toContain("gateway_error");
    expect(JSON.stringify(body)).not.toContain("metadata");
  });
});

describe("disputes", () => {
  it("filters by the day a dispute was opened, within the state asked for", async () => {
    await call(
      getDisputes,
      "/api/admin/disputes?state=lost&from=2026-12-09&to=2026-12-09",
    );
    const where = { status: { in: ["LOST"] }, createdAt: DAY };
    expect(mockPrisma.dispute.count.mock.calls[0][0]).toEqual({ where });
    const page = mockPrisma.dispute.findMany.mock.calls[0][0];
    expect(page.where).toEqual(where);
    // A decided state lists newest first.
    expect(page.orderBy).toEqual([{ createdAt: "desc" }, { id: "desc" }]);
  });

  it("opens the open view on the set the badge counts, waiting-on-us first by deadline", async () => {
    mockPrisma.dispute.count.mockResolvedValue(3);
    await call(getDisputes, "/api/admin/disputes?state=open");
    expect(mockPrisma.dispute.count.mock.calls[0][0]).toEqual({
      where: OPEN_DISPUTE_WHERE,
    });
    const reads = mockPrisma.dispute.findMany.mock.calls.map(([args]) => args);
    expect(reads[0].where.AND[0]).toEqual(OPEN_DISPUTE_WHERE);
    expect(reads[0].orderBy).toEqual([
      { dueAt: { sort: "asc", nulls: "last" } },
      { createdAt: "desc" },
      { id: "desc" },
    ]);
  });

  it("lists one state that waits on us by deadline alone", async () => {
    await call(getDisputes, "/api/admin/disputes?state=needs_response");
    const [page] = mockPrisma.dispute.findMany.mock.calls.map(([a]) => a);
    expect(page.where).toEqual({
      status: { in: ["WARNING_NEEDS_RESPONSE", "NEEDS_RESPONSE"] },
    });
    expect(page.orderBy[0]).toEqual({ dueAt: { sort: "asc", nulls: "last" } });
  });

  it("answers 400 for a state it does not know, a stored status included", async () => {
    for (const state of ["WARNING_CLOSED", "NEEDS_RESPONSE", "urgent"]) {
      const res = await call(getDisputes, `/api/admin/disputes?state=${state}`);
      expect(res.status).toBe(400);
    }
    expect(mockPrisma.dispute.findMany).not.toHaveBeenCalled();
  });

  it("exports the filtered set in the list's order, with the day range, as CSV", async () => {
    const dispute = {
      id: "0199a1b2-0000-7000-8000-00000000000d",
      disputeId: "disp_Q1w2e3r4t5y6u7",
      amountPaise: 150_050,
      currency: "INR",
      status: "WARNING_NEEDS_RESPONSE",
      reason: "fraudulent",
      paymentGateway: "RAZORPAY",
      dueAt: new Date("2026-12-12T04:00:00Z"),
      createdAt: new Date("2026-12-09T04:00:00Z"),
      evidence: { secret: "evidence-body" },
      internalNotes: "internal-note",
      payment: {
        id: "pay-row-1",
        paymentIntent: "order_Q1w2e3r4t5y6u7",
        gatewayPaymentId: "pay_Q1w2e3r4t5y6u7",
        user: { id: "user-1", name: "Priya Anderson", email: "p@example.test" },
        appointment: null,
      },
    };
    mockPrisma.dispute.findMany.mockResolvedValue([dispute]);
    const res = await call(
      getDisputes,
      "/api/admin/disputes?state=needs_response&from=2026-12-09&to=2026-12-09&page=4&limit=5&format=csv",
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Disposition")).toMatch(
      /^attachment; filename="disputes-\d{4}-\d{2}-\d{2}\.csv"$/,
    );
    const read = mockPrisma.dispute.findMany.mock.calls[0][0];
    expect(read.where).toEqual({
      status: { in: ["WARNING_NEEDS_RESPONSE", "NEEDS_RESPONSE"] },
      createdAt: DAY,
    });
    expect(read).toMatchObject({ skip: 0, take: 5001 });
    expect(read.relationLoadStrategy).toBe("join");
    // The export counts nothing.
    expect(mockPrisma.dispute.count).not.toHaveBeenCalled();

    const [header, line] = (await res.text()).trimEnd().split("\r\n");
    expect(header.replace("\uFEFF", "").split(",")).toEqual([
      "Opened (IST)",
      "Respond by (IST)",
      "Payer name",
      "Payer email",
      "Booking",
      "Amount",
      "Currency",
      "State",
      "Reason",
      "Dispute ID",
      "Payment ID",
      "Order ID",
      "Payment record ID",
      "Record ID",
    ]);
    expect(line).toContain("2026-12-09 09:30,2026-12-12 09:30,Priya Anderson,");
    expect(line).toContain(",1500.50,INR,Needs our evidence,");
    expect(line).toContain("disp_Q1w2e3r4t5y6u7,pay_Q1w2e3r4t5y6u7,");
    expect(line).not.toContain("evidence-body");
    expect(line).not.toContain("internal-note");
  });
});

describe("Home's Today links open the rows each figure counted", () => {
  const today = todayMoneyWhere(DAY);
  const links = todayListQuery(TODAY);

  it("Captured: the Payments list's where is the figure's predicate", async () => {
    const params = linkParams(links.payments);
    expect(Object.fromEntries(params)).toEqual({
      status: "SUCCEEDED",
      from: TODAY,
      to: TODAY,
    });
    const { where } = paymentListWhere(
      paymentListQuerySchema.parse(Object.fromEntries(params)),
    );
    expect(where).toEqual(today.captured);

    await call(getPayments, `/api/admin/payments${links.payments}`);
    expect(mockPrisma.payment.count).toHaveBeenCalledWith({
      where: today.captured,
    });
  });

  it("Refunded: the Refunds list's where is the figure's predicate, on the All tab", async () => {
    const params = linkParams(links.refunds);
    expect(params.get("tab")).toBeNull();
    expect(
      refundStatusDayWhere({ status: "SUCCEEDED", from: TODAY, to: TODAY }),
    ).toEqual(today.refunded);

    params.delete("tab");
    await call(getRefunds, `/api/admin/refunds?${params}`);
    expect(mockPrisma.refund.count.mock.calls[0][0]).toEqual({
      where: today.refunded,
    });
  });

  it("Disputes opened: every state, opened that day", async () => {
    const params = linkParams(links.disputes);
    // The page reads `state=all` as no state filter.
    expect(params.get("state")).toBe("all");
    params.delete("state");
    const { where } = disputeListWhere(
      disputeListQuerySchema.parse(Object.fromEntries(params)),
      { email: true },
    );
    expect(where).toEqual(today.disputesOpened);

    await call(getDisputes, `/api/admin/disputes?${params}`);
    expect(mockPrisma.dispute.count.mock.calls[0][0]).toEqual({
      where: today.disputesOpened,
    });
  });
  it("Payouts sent: the Payouts list's where is the figure's predicate, on the paid status", async () => {
    const params = linkParams(links.payouts);
    expect(Object.fromEntries(params)).toEqual({
      status: "paid",
      from: TODAY,
      to: TODAY,
    });
    // The page sends its `status` to the list as the status group.
    const { group, from, to } = adminPayoutsQuerySchema.parse({
      group: params.get("status"),
      from: params.get("from"),
      to: params.get("to"),
    });
    expect(payoutListWhere({ group, from, to })).toEqual(today.payoutsSent);
    expect(today.payoutsSent).toEqual({
      status: "COMPLETED",
      processedAt: DAY,
    });

    await call(
      getPayouts,
      `/api/admin/payouts?group=paid&from=${TODAY}&to=${TODAY}`,
    );
    expect(mockPrisma.expertPayout.count).toHaveBeenCalledWith({
      where: today.payoutsSent,
    });
  });
});
