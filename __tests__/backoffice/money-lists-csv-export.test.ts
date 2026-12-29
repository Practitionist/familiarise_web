/**
 * @vitest-environment node
 */

/**
 * `?format=csv` on the payments, refunds and disputes lists exports the list's
 * own filtered rows: the same `where`, order and allowlist, with no paging, and
 * a header that says when the row cap cut the file short.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

import {
  CSV_EXPORT_ROW_CAP,
  CSV_EXPORT_TRUNCATED_HEADER,
} from "@/lib/backoffice/csv-export";
import { RESPONSE_DUE_DISPUTE_STATUSES } from "@/lib/backoffice/queue-predicates";

vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
const mockRequireSurface = vi.hoisted(() => vi.fn());
vi.mock("../../lib/auth-helpers", () => ({
  requireBackofficeSurface: (...a: unknown[]) => mockRequireSurface(...a),
}));

const mockPaymentFindMany = vi.hoisted(() => vi.fn());
const mockPaymentCount = vi.hoisted(() => vi.fn());
const mockRefundFindMany = vi.hoisted(() => vi.fn());
const mockRefundCount = vi.hoisted(() => vi.fn());
const mockDisputeFindMany = vi.hoisted(() => vi.fn());
const mockDisputeCount = vi.hoisted(() => vi.fn());
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    payment: {
      findMany: (...a: unknown[]) => mockPaymentFindMany(...a),
      count: (...a: unknown[]) => mockPaymentCount(...a),
    },
    refund: {
      findMany: (...a: unknown[]) => mockRefundFindMany(...a),
      count: (...a: unknown[]) => mockRefundCount(...a),
    },
    dispute: {
      findMany: (...a: unknown[]) => mockDisputeFindMany(...a),
      count: (...a: unknown[]) => mockDisputeCount(...a),
    },
    // A CSV export writes its audit row here before it answers the file.
    opsActionLog: { create: async () => ({ id: "export-audit" }) },
  },
}));

import { GET as disputesGet } from "../../app/api/admin/disputes/route";
import { GET as paymentsGet } from "../../app/api/admin/payments/route";
import { GET as refundsGet } from "../../app/api/admin/refunds/route";

const appointment = {
  id: "appt-1",
  appointmentType: "CLASS",
  consultation: null,
  mentorship: null,
  webinar: null,
  class: { classPlan: { title: "Spoken Hindi, beginners" } },
  trial: null,
};
const user = {
  id: "user-1",
  name: '=HYPERLINK("http://evil.test")',
  email: "priya@example.test",
};

/** A whole row, as a database that ignored the select would return it. */
const paymentRow = {
  id: "0199a1b2-0000-7000-8000-000000000001",
  amountPaise: 150_050,
  currency: "INR",
  paymentIntent: "order_Q1w2e3r4t5y6u7",
  gatewayPaymentId: "pay_Q1w2e3r4t5y6u7",
  paymentGateway: "RAZORPAY",
  paymentStatus: "SUCCEEDED",
  isMockPayment: false,
  createdAt: new Date("2026-11-01T20:15:00Z"),
  payerVpaHash: "a".repeat(64),
  payerPhoneHash: "b".repeat(64),
  refundOwedReason: "owed-note",
  clientIdempotencyKey: "idem-key",
  user,
  appointment,
  digitalProductPurchase: null,
  refunds: [{ amountPaise: 50_000 }],
  disputes: [],
  consumerInvoice: {
    id: "inv-1",
    invoiceNumber: "FAM/26-27/000123",
    issuedAt: new Date("2026-11-01T20:16:00Z"),
  },
};
const refundRow = {
  id: "0199a1b2-0000-7000-8000-000000000002",
  refundId: "rfnd_Q1w2e3r4t5y6u7",
  amountPaise: 50_000,
  currency: "INR",
  status: "FAILED",
  reason: "HOST_CANCELLED_SESSION",
  paymentGateway: "RAZORPAY",
  createdAt: new Date("2026-11-02T04:00:00Z"),
  metadata: { gateway: "raw-metadata" },
  failureReason: "BAD_REQUEST_ERROR",
  supportRecommendation: {
    case: { id: "case-1", referenceNumber: "FAM-2026-000042" },
  },
  payment: {
    id: paymentRow.id,
    paymentIntent: paymentRow.paymentIntent,
    gatewayPaymentId: paymentRow.gatewayPaymentId,
    payerVpaHash: "a".repeat(64),
    user,
    appointment,
  },
};

const call = (route: (r: NextRequest) => Promise<Response>, path: string) =>
  route(new NextRequest(`http://test${path}`));

const parse = (csv: string) =>
  csv
    .trimEnd()
    .split("\r\n")
    .map((line) => line.split(","));

beforeEach(() => {
  mockRequireSurface.mockReset().mockResolvedValue({
    session: { user: { id: "admin-1", role: "ADMIN" } },
  });
  mockPaymentFindMany.mockReset().mockResolvedValue([paymentRow]);
  mockPaymentCount.mockReset().mockResolvedValue(1);
  mockRefundFindMany.mockReset().mockResolvedValue([refundRow]);
  mockRefundCount.mockReset().mockResolvedValue(1);
});

const ORG_ID = "0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";

describe("payments export", () => {
  it("reads with the list's where, order and select, and ignores page and limit", async () => {
    const filters = `status=SUCCEEDED&search=pay_1&orgId=${ORG_ID}&from=2026-11-01&to=2026-11-02`;
    await call(paymentsGet, `/api/admin/payments?${filters}&page=3&limit=10`);
    const list = mockPaymentFindMany.mock.calls[0][0];
    expect(list).toMatchObject({ skip: 20, take: 10 });

    await call(
      paymentsGet,
      `/api/admin/payments?${filters}&page=3&limit=10&format=csv`,
    );
    const exported = mockPaymentFindMany.mock.calls[1][0];
    expect(exported.where).toEqual(list.where);
    // The export honours the day range: 1 and 2 Nov in India, both whole days.
    const days = {
      gte: new Date("2026-10-31T18:30:00.000Z"),
      lt: new Date("2026-11-02T18:30:00.000Z"),
    };
    expect(exported.where).toEqual({
      paymentStatus: "SUCCEEDED",
      organizationId: ORG_ID,
      OR: [{ capturedAt: days }, { capturedAt: null, createdAt: days }],
      AND: [{ gatewayPaymentId: "pay_1" }],
    });
    expect(exported.orderBy).toEqual(list.orderBy);
    expect(exported.select).toBe(list.select);
    expect(exported.relationLoadStrategy).toBe("join");
    expect(exported.take).toBe(CSV_EXPORT_ROW_CAP + 1);
    expect(exported).not.toHaveProperty("skip");
    // The export counts nothing: one statement.
    expect(mockPaymentCount).toHaveBeenCalledTimes(1);
  });

  it("answers a CSV attachment with rupees, India time and whole ids", async () => {
    const res = await call(paymentsGet, "/api/admin/payments?format=csv");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("text/csv; charset=utf-8");
    expect(res.headers.get("Content-Disposition")).toMatch(
      /^attachment; filename="payments-\d{4}-\d{2}-\d{2}\.csv"$/,
    );
    expect(res.headers.get(CSV_EXPORT_TRUNCATED_HEADER)).toBeNull();
    const text = await res.text();
    const [header] = parse(text);
    expect(header).toEqual([
      "Created (IST)",
      "Buyer name",
      "Buyer email",
      "Booking or product",
      "Booking type",
      "Amount",
      "Currency",
      "Status",
      "Refunded",
      "Disputed",
      "Gateway",
      "Mock payment",
      "Invoice number",
      "Order ID",
      "Payment ID",
      "Record ID",
    ]);
    expect(text).toContain("2026-11-02 01:45");
    expect(text).toContain(
      ",1500.50,INR,Paid,Part refunded,No,Razorpay,No,FAM/26-27/000123,",
    );
    expect(text).toContain(
      "order_Q1w2e3r4t5y6u7,pay_Q1w2e3r4t5y6u7,0199a1b2-0000-7000-8000-000000000001",
    );
    expect(text).toContain('"Spoken Hindi, beginners",Class');
    // A name that starts like a formula is exported as text.
    expect(text).toContain(`"'=HYPERLINK(""http://evil.test"")"`);
  });

  it("exports nothing the list does not send", async () => {
    const text = await (
      await call(paymentsGet, "/api/admin/payments?format=csv")
    ).text();
    for (const secret of [
      "a".repeat(64),
      "b".repeat(64),
      "owed-note",
      "idem-key",
    ]) {
      expect(text).not.toContain(secret);
    }
  });

  it("sets the truncated header and sends the cap when one row more comes back", async () => {
    mockPaymentFindMany.mockResolvedValue(
      Array.from({ length: CSV_EXPORT_ROW_CAP + 1 }, (_, i) => ({
        ...paymentRow,
        id: `row-${i}`,
        user: { ...user, name: "Priya" },
      })),
    );
    const res = await call(paymentsGet, "/api/admin/payments?format=csv");
    expect(res.headers.get(CSV_EXPORT_TRUNCATED_HEADER)).toBe("1");
    const rows = (await res.text()).trimEnd().split("\r\n");
    expect(rows).toHaveLength(CSV_EXPORT_ROW_CAP + 1);
    expect(rows.at(-1)).toContain(`row-${CSV_EXPORT_ROW_CAP - 1}`);
  });

  it("is behind the list's own gate", async () => {
    mockRequireSurface.mockResolvedValue({
      error: new Response(null, { status: 403 }),
    });
    const res = await call(paymentsGet, "/api/admin/payments?format=csv");
    expect(res.status).toBe(403);
    expect(mockRequireSurface).toHaveBeenCalledWith("payments.read");
    expect(mockPaymentFindMany).not.toHaveBeenCalled();
  });

  it("answers 400 for a format it does not export", async () => {
    const res = await call(paymentsGet, "/api/admin/payments?format=xlsx");
    expect(res.status).toBe(400);
    expect(mockPaymentFindMany).not.toHaveBeenCalled();
  });
});

describe("refunds export", () => {
  it("reads with the list's where, order and select, and ignores page and limit", async () => {
    const filters =
      "status=FAILED&gateway=RAZORPAY&search=rfnd_1&from=2026-11-02&to=2026-11-02";
    await call(refundsGet, `/api/admin/refunds?${filters}&page=2&limit=50`);
    const list = mockRefundFindMany.mock.calls[0][0];
    expect(list).toMatchObject({ skip: 50, take: 50 });
    mockRefundCount.mockClear();

    await call(
      refundsGet,
      `/api/admin/refunds?${filters}&page=2&limit=50&format=csv`,
    );
    const exported = mockRefundFindMany.mock.calls[1][0];
    expect(exported.where).toEqual(list.where);
    // The export honours the day range: 2 Nov in India.
    expect(exported.where).toMatchObject({
      status: "FAILED",
      paymentGateway: "RAZORPAY",
      createdAt: {
        gte: new Date("2026-11-01T18:30:00.000Z"),
        lt: new Date("2026-11-02T18:30:00.000Z"),
      },
    });
    expect(exported.orderBy).toEqual(list.orderBy);
    expect(exported.select).toBe(list.select);
    expect(exported.take).toBe(CSV_EXPORT_ROW_CAP + 1);
    expect(exported).not.toHaveProperty("skip");
    // No list total and no status tiles: one statement.
    expect(mockRefundCount).not.toHaveBeenCalled();
  });

  it("answers a CSV attachment with no metadata or failure text", async () => {
    const res = await call(refundsGet, "/api/admin/refunds?format=csv");
    expect(res.headers.get("Content-Disposition")).toMatch(
      /^attachment; filename="refunds-\d{4}-\d{2}-\d{2}\.csv"$/,
    );
    const text = await res.text();
    expect(parse(text)[0]).toEqual([
      "Created (IST)",
      "Buyer name",
      "Buyer email",
      "Booking",
      "Booking type",
      "Amount",
      "Currency",
      "Status",
      "Reason",
      "Requested by",
      "Support case",
      "Gateway",
      "Refund ID",
      "Payment ID",
      "Order ID",
      "Payment record ID",
      "Record ID",
    ]);
    expect(text).toContain(
      ",500.00,INR,Refund failed,HOST_CANCELLED_SESSION,,FAM-2026-000042,Razorpay,rfnd_Q1w2e3r4t5y6u7,pay_Q1w2e3r4t5y6u7,order_Q1w2e3r4t5y6u7,",
    );
    expect(text).toContain("2026-11-02 09:30");
    for (const secret of [
      "raw-metadata",
      "BAD_REQUEST_ERROR",
      "a".repeat(64),
    ]) {
      expect(text).not.toContain(secret);
    }
  });

  it("sets the truncated header when one row more than the cap comes back", async () => {
    mockRefundFindMany.mockResolvedValue(
      Array.from({ length: CSV_EXPORT_ROW_CAP + 1 }, () => refundRow),
    );
    const res = await call(refundsGet, "/api/admin/refunds?format=csv");
    expect(res.headers.get(CSV_EXPORT_TRUNCATED_HEADER)).toBe("1");
    expect((await res.text()).trimEnd().split("\r\n")).toHaveLength(
      CSV_EXPORT_ROW_CAP + 1,
    );
  });

  it("is behind the list's own gate", async () => {
    mockRequireSurface.mockResolvedValue({
      error: new Response(null, { status: 403 }),
    });
    const res = await call(refundsGet, "/api/admin/refunds?format=csv");
    expect(res.status).toBe(403);
    expect(mockRequireSurface).toHaveBeenCalledWith("refunds.read");
    expect(mockRefundFindMany).not.toHaveBeenCalled();
  });
});

describe("disputes export", () => {
  // Part of a gateway id: a fragment search, the kind a page's count is capped for.
  const FRAGMENT = "Q1w2e3r4";
  const disputeRow = (status: string, n: number) => ({
    id: `0199a1b2-0000-7000-8000-${String(n).padStart(12, "0")}`,
    disputeId: `disp_${n}`,
    amountPaise: 150_000,
    status,
    reason: "FRAUD",
    paymentGateway: "RAZORPAY",
    dueAt: new Date("2026-11-10T04:00:00Z"),
    createdAt: new Date("2026-11-02T04:00:00Z"),
    payment: {
      id: paymentRow.id,
      paymentIntent: paymentRow.paymentIntent,
      gatewayPaymentId: paymentRow.gatewayPaymentId,
      user,
      appointment,
    },
  });
  type Read = {
    where: { AND: [unknown, { status: { in?: string[]; notIn?: string[] } }] };
    skip: number;
    take: number;
  };
  const isWaitingRead = (args: Read) =>
    args.where.AND[1].status.in !== undefined;

  /** 700 disputes wait on a response under the search and 2 others match it. */
  function manyWaiting() {
    mockDisputeCount.mockImplementation(async (args: { take?: number }) =>
      Math.min(700, args.take ?? Number.POSITIVE_INFINITY),
    );
    mockDisputeFindMany.mockImplementation(async (args: Read) =>
      isWaitingRead(args)
        ? Array.from({ length: Math.min(700, args.take) }, (_, i) =>
            disputeRow("NEEDS_RESPONSE", i),
          )
        : [disputeRow("WON", 9001), disputeRow("LOST", 9002)].slice(
            0,
            args.take,
          ),
    );
  }

  beforeEach(() => {
    mockDisputeFindMany.mockReset();
    mockDisputeCount.mockReset();
    mockRequireSurface.mockResolvedValue({
      session: { user: { id: "admin-1", role: "ADMIN" } },
    });
  });

  it("exports every waiting dispute under a fragment search, before the others, with no row cut", async () => {
    manyWaiting();
    const res = await call(
      disputesGet,
      `/api/admin/disputes?search=${FRAGMENT}&format=csv`,
    );
    expect(res.status).toBe(200);
    // The waiting disputes are counted in full: a page's fragment-search cap would stop at 500.
    expect(mockDisputeCount).toHaveBeenCalledTimes(1);
    expect(mockDisputeCount.mock.calls[0][0]).not.toHaveProperty("take");
    expect(mockDisputeCount.mock.calls[0][0].where.AND[1]).toEqual({
      status: { in: RESPONSE_DUE_DISPUTE_STATUSES },
    });
    const [waitingRead, restRead] = mockDisputeFindMany.mock.calls.map(
      ([args]) => args as Read,
    );
    expect(waitingRead).toMatchObject({ skip: 0, take: 700 });
    expect(restRead).toMatchObject({
      skip: 0,
      take: CSV_EXPORT_ROW_CAP + 1 - 700,
    });
    expect(res.headers.get(CSV_EXPORT_TRUNCATED_HEADER)).toBeNull();
    const lines = (await res.text()).trimEnd().split("\r\n");
    // The header line, 700 waiting disputes, then the 2 others.
    expect(lines).toHaveLength(1 + 700 + 2);
    const disputeIdOf = (line: string) => /,(disp_\d+),/.exec(line)?.[1];
    expect(lines.slice(1, 701).map(disputeIdOf)).toEqual(
      Array.from({ length: 700 }, (_, i) => `disp_${i}`),
    );
    expect(lines.slice(701).map(disputeIdOf)).toEqual([
      "disp_9001",
      "disp_9002",
    ]);
  });

  it("keeps the fragment-search cap on a page of the list", async () => {
    manyWaiting();
    await call(disputesGet, `/api/admin/disputes?search=${FRAGMENT}`);
    const waitingCount = mockDisputeCount.mock.calls
      .map(([args]) => args as { where: { AND?: unknown[] }; take?: number })
      .find((args) => Array.isArray(args.where.AND) && args.where.AND[1]);
    expect(waitingCount?.take).toBe(500);
  });

  it("is behind the list's own gate", async () => {
    mockRequireSurface.mockResolvedValue({
      error: new Response(null, { status: 403 }),
    });
    const res = await call(disputesGet, "/api/admin/disputes?format=csv");
    expect(res.status).toBe(403);
    expect(mockRequireSurface).toHaveBeenCalledWith("disputes.read");
    expect(mockDisputeFindMany).not.toHaveBeenCalled();
  });
});
