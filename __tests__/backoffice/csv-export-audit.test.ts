/**
 * @vitest-environment node
 */

/**
 * Every back-office CSV export leaves one audit row, written before the file is answered: who
 * exported which list, under which filters, and how many rows. A search term may be a person's
 * email, so the row keeps only that one was applied. An export whose row cannot be written sends
 * no file, and reading a page of the same list writes nothing.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { CSV_EXPORT_ROW_CAP } from "@/lib/backoffice/csv-export";

const UUID = "0193a8b2-5c4e-7abc-8def-0123456789ab";

const mockCreate = vi.hoisted(() =>
  vi.fn(async function (_args: unknown) {
    return { id: "log-1" };
  }),
);
/** Rows a model's `findMany` answers with, or its `groupBy` under `<model>.groupBy`; every other read is empty. */
let mockRows: Record<string, unknown[]> = vi.hoisted(() => ({}));
/** The last `findMany` arguments each model was read with. */
let mockRead: Record<string, unknown> = vi.hoisted(() => ({}));

vi.mock("@/lib/prisma", () => {
  const model = (name: string) =>
    new Proxy(
      {},
      {
        get: (_t, method: string) => async (args: unknown) => {
          if (name === "opsActionLog" && method === "create") {
            return mockCreate(args);
          }
          if (method === "findMany") {
            mockRead[name] = args;
            return mockRows[name] ?? [];
          }
          if (method === "groupBy") return mockRows[`${name}.groupBy`] ?? [];
          if (method === "count") return 0;
          return null;
        },
      },
    );
  const client: Record<string, unknown> = new Proxy(
    {},
    {
      get: (_t, prop: string) => {
        if (prop === "__esModule") return false;
        if (prop === "$queryRaw") return async () => [];
        if (prop === "$transaction")
          return async (arg: unknown) =>
            Array.isArray(arg)
              ? Promise.all(arg)
              : (arg as (tx: unknown) => unknown)(client);
        return model(prop);
      },
    },
  );
  return { __esModule: true, default: client };
});

let mockRole: "ADMIN" | "STAFF" = vi.hoisted(() => "ADMIN");
vi.mock("@/lib/auth-helpers", () => ({
  requireBackofficeSurface: async () => ({
    session: {
      user: { id: "0193a8b2-0000-7000-8000-00000000000a", role: mockRole },
    },
  }),
}));
vi.mock("@/lib/feature-flags", () => ({ ENABLE_TDS_ADMIN_VIEW: true }));
vi.mock("@sentry/nextjs", () => ({
  captureException: vi.fn(),
  captureMessage: vi.fn(),
}));
vi.mock("@/lib/observability/report", () => ({
  reportSentryError: vi.fn(),
  reportSentryMessage: vi.fn(),
}));

import { NextRequest } from "next/server";

import { GET as disputesGet } from "@/app/api/admin/disputes/route";
import { GET as invoicesGet } from "@/app/api/admin/invoices/route";
import { GET as opsLogGet } from "@/app/api/admin/ops-actions/route";
import { GET as paymentsGet } from "@/app/api/admin/payments/route";
import { GET as payoutsGet } from "@/app/api/admin/payouts/route";
import { GET as refundsGet } from "@/app/api/admin/refunds/route";
import { GET as tdsGet } from "@/app/api/admin/tds/route";

const ACTOR = "0193a8b2-0000-7000-8000-00000000000a";

type Handler = (req: NextRequest) => Promise<Response>;

interface Export {
  label: string;
  handler: Handler;
  /** The list's path with the filters under test, without `format`. */
  path: string;
  surface: string;
  action: string;
  targetKind: string;
  filters: Record<string, unknown>;
}

const EXPORTS: Export[] = [
  {
    label: "payments",
    handler: paymentsGet,
    path: `/api/admin/payments?status=SUCCEEDED&type=one_off&orgId=${UUID}&from=2026-11-01&to=2026-11-30`,
    surface: "payments.read",
    action: "payments.export",
    targetKind: "PaymentsExport",
    filters: {
      status: "SUCCEEDED",
      type: "one_off",
      orgId: UUID,
      from: "2026-11-01",
      to: "2026-11-30",
      searchApplied: false,
    },
  },
  {
    label: "refunds",
    handler: refundsGet,
    path: "/api/admin/refunds?status=FAILED&gateway=RAZORPAY&from=2026-11-01",
    surface: "refunds.read",
    action: "refunds.export",
    targetKind: "RefundsExport",
    filters: {
      status: "FAILED",
      gateway: "RAZORPAY",
      from: "2026-11-01",
      to: null,
      searchApplied: false,
    },
  },
  {
    label: "disputes",
    handler: disputesGet,
    path: `/api/admin/disputes?state=won&orgId=${UUID}`,
    surface: "disputes.read",
    action: "disputes.export",
    targetKind: "DisputesExport",
    filters: {
      state: "won",
      orgId: UUID,
      from: null,
      to: null,
      searchApplied: false,
    },
  },
  {
    label: "payouts",
    handler: payoutsGet,
    path: `/api/admin/payouts?group=awaiting&kind=INSTANT&orgId=${UUID}&to=2026-11-30`,
    surface: "payouts.read",
    action: "payouts.export",
    targetKind: "PayoutsExport",
    filters: {
      status: null,
      group: "awaiting",
      kind: "INSTANT",
      orgId: UUID,
      needsReconciliation: false,
      from: null,
      to: "2026-11-30",
      searchApplied: false,
    },
  },
  {
    label: "learner invoices",
    handler: invoicesGet,
    path: "/api/admin/invoices?scope=b2c&month=2026-11",
    surface: "invoices.read",
    action: "invoices.export",
    targetKind: "InvoicesExport",
    filters: {
      scope: "b2c",
      status: null,
      month: "2026-11",
      searchApplied: false,
    },
  },
  {
    label: "organisation invoices",
    handler: invoicesGet,
    path: "/api/admin/invoices?scope=b2b&status=PAID",
    surface: "invoices.read",
    action: "invoices.export",
    targetKind: "InvoicesExport",
    filters: {
      scope: "b2b",
      status: "PAID",
      month: null,
      searchApplied: false,
    },
  },
  {
    label: "TDS quarter",
    handler: tdsGet,
    path: "/api/admin/tds?view=quarter&fy=2026-27&quarter=3",
    surface: "tds.read",
    action: "tds.export",
    targetKind: "TdsExport",
    filters: { financialYear: "2026-27", quarter: 3, searchApplied: false },
  },
  {
    label: "audit log",
    handler: opsLogGet,
    path: `/api/admin/ops-actions?action=refund.issue&targetKind=Payment&actorUserId=${UUID}&since=2026-11-01`,
    surface: "opsLog.read",
    action: "auditLog.export",
    targetKind: "AuditLogExport",
    filters: {
      surface: null,
      targetKind: "Payment",
      action: "refund.issue",
      preset: null,
      since: "2026-11-01",
      until: null,
      actorUserId: UUID,
      targetId: null,
      targetIdApplied: false,
    },
  },
];

const call = (handler: Handler, path: string) =>
  handler(new NextRequest(`http://localhost${path}`));
const csv = (path: string) => `${path}&format=csv`;
const rowWritten = () =>
  (mockCreate.mock.calls[0][0] as { data: Record<string, unknown> }).data;

beforeEach(() => {
  mockCreate.mockClear();
  mockRows = {};
  mockRead = {};
  mockRole = "ADMIN";
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

describe.each(EXPORTS)("$label export", (list) => {
  it("writes one audit row with the actor, the list, the filters and the row count", async () => {
    const res = await call(list.handler, csv(list.path));
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toMatch(/text\/csv/);
    expect(mockCreate).toHaveBeenCalledTimes(1);
    expect(rowWritten()).toMatchObject({
      actorUserId: ACTOR,
      actorRole: "ADMIN",
      surface: list.surface,
      action: list.action,
      targetKind: list.targetKind,
      targetId: "csv",
      reason: "CSV export",
      after: { filters: list.filters, rows: 0, truncated: false },
    });
  });

  it("sends no file when the audit row cannot be written", async () => {
    mockCreate.mockRejectedValueOnce(new Error("db down"));
    const res = await call(list.handler, csv(list.path));
    expect(res.status).toBe(500);
    expect(res.headers.get("Content-Type")).not.toMatch(/text\/csv/);
    expect(res.headers.get("Content-Disposition")).toBeNull();
  });

  it("writes no audit row for a page of the list", async () => {
    const res = await call(list.handler, list.path);
    expect(res.status).toBe(200);
    expect(mockCreate).not.toHaveBeenCalled();
  });
});

describe("what an export's audit row keeps of a search", () => {
  const SEARCHED: Array<[string, Handler, string]> = [
    ["payments", paymentsGet, "/api/admin/payments?search=priya%40example.com"],
    ["refunds", refundsGet, "/api/admin/refunds?search=priya%40example.com"],
    ["disputes", disputesGet, "/api/admin/disputes?search=priya%40example.com"],
    ["payouts", payoutsGet, "/api/admin/payouts?search=priya%40example.com"],
    [
      "learner invoices",
      invoicesGet,
      "/api/admin/invoices?scope=b2c&q=priya%40example.com",
    ],
    [
      "organisation invoices",
      invoicesGet,
      "/api/admin/invoices?scope=b2b&q=priya%40example.com",
    ],
    [
      "TDS quarter",
      tdsGet,
      "/api/admin/tds?view=quarter&fy=2026-27&quarter=3&q=priya%40example.com",
    ],
  ];

  it.each(SEARCHED)(
    "%s: that a search was applied, never its text",
    async (_label, handler, path) => {
      const res = await call(handler, csv(path));
      expect(res.status).toBe(200);
      const data = rowWritten();
      expect(data.after).toMatchObject({ filters: { searchApplied: true } });
      expect(JSON.stringify(data)).not.toContain("priya");
    },
  );

  it("audit log: a record filter that is not an id is a flag, never its text", async () => {
    await call(
      opsLogGet,
      csv("/api/admin/ops-actions?targetId=priya%40example.com"),
    );
    const data = rowWritten();
    expect(data.after).toMatchObject({
      filters: { targetId: null, targetIdApplied: true },
    });
    expect(JSON.stringify(data)).not.toContain("priya");
  });
});

describe("the row count an export records", () => {
  const payment = (n: number) => ({
    id: `0199a1b2-0000-7000-8000-${String(n).padStart(12, "0")}`,
    amountPaise: 100,
    paymentIntent: null,
    gatewayPaymentId: null,
    paymentGateway: "RAZORPAY",
    paymentStatus: "SUCCEEDED",
    isMockPayment: false,
    createdAt: new Date("2026-11-01T00:00:00Z"),
    user: null,
    appointment: null,
    digitalProductPurchase: null,
    refunds: [],
    disputes: [],
    consumerInvoice: null,
  });

  it("is the number of rows in the file", async () => {
    mockRows = { payment: [payment(1), payment(2), payment(3)] };
    await call(paymentsGet, "/api/admin/payments?format=csv");
    expect(rowWritten().after).toMatchObject({ rows: 3, truncated: false });
  });

  it("stops at the cap and says the file was cut short", async () => {
    mockRows = {
      payment: Array.from({ length: CSV_EXPORT_ROW_CAP + 1 }, (_, i) =>
        payment(i),
      ),
    };
    await call(paymentsGet, "/api/admin/payments?format=csv");
    expect(rowWritten().after).toMatchObject({
      rows: CSV_EXPORT_ROW_CAP,
      truncated: true,
    });
  });

  it("says a TDS quarter's file was cut short when its grouped read was capped, with the rows the file holds", async () => {
    // One group for each deductee, in the read's order, and one past the cap.
    mockRows = {
      "tDSRecord.groupBy": Array.from(
        { length: CSV_EXPORT_ROW_CAP + 1 },
        (_, i) => ({
          expertProfileId: `cp-${String(i).padStart(5, "0")}`,
          organizationId: null,
          tdsSection: "194O",
          challanNumber: null,
          certificateNumber: null,
          isReportedInForm26Q: false,
          _sum: { tdsAmountPaise: BigInt(1_000) },
          _max: { cumulativeAmountCreditedPaise: BigInt(100_000) },
          _count: 1,
        }),
      ),
    };
    await call(
      tdsGet,
      "/api/admin/tds?view=quarter&fy=2026-27&quarter=1&format=csv",
    );
    expect(rowWritten().after).toMatchObject({
      rows: CSV_EXPORT_ROW_CAP,
      truncated: true,
    });
  });
});

describe("a staff member exporting the audit log", () => {
  it("exports their own rows only, and is recorded as the actor of the export", async () => {
    mockRole = "STAFF";
    const res = await call(opsLogGet, "/api/admin/ops-actions?format=csv");
    expect(res.status).toBe(200);
    expect(mockRead.opsActionLog).toMatchObject({
      where: { actorUserId: ACTOR },
    });
    expect(rowWritten()).toMatchObject({
      actorUserId: ACTOR,
      actorRole: "STAFF",
      action: "auditLog.export",
    });
  });
});
