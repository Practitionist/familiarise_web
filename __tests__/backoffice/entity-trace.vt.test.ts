/**
 * @vitest-environment node
 */

import { beforeEach, expect, it, vi } from "vitest";
const calls: Record<string, unknown[]> = {};
function mockFindMany(model: string, rows: () => unknown[]) {
  return vi.fn(async (args: unknown) => {
    calls[model] = [...(calls[model] ?? []), args];
    return rows();
  });
}
const mockAt = vi.hoisted(() => new Date("2026-10-01T10:00:00Z"));
const mockRefundRow = vi.hoisted(() => (i: number) => ({
  id: `r${i}`,
  amountPaise: 100,
  status: "SUCCEEDED",
  reason: null,
  refundId: `rfnd_${i}`,
  failureReason: null,
  failedAt: null,
  cascadedAt: null,
  deletedAt: null,
  createdAt: mockAt,
  updatedAt: mockAt,
}));

const mockPayment = vi.hoisted(
  () =>
    (id: string, over: Record<string, unknown> = {}) => ({
      id,
      amountPaise: 50000,
      paymentStatus: "SUCCEEDED",
      paymentGateway: "RAZORPAY",
      paymentIntent: `order_${id}`,
      gatewayPaymentId: `rzp_${id}`,
      userId: "user_1",
      appointmentId: null,
      organizationId: null,
      hostOrganizationId: null,
      billableToOrgInvoiceId: null,
      parentPaymentId: null,
      refundOwedPaise: null,
      refundOwedReason: null,
      refundOwedAt: null,
      capturedAt: mockAt,
      lastReconciledAt: null,
      deletedAt: null,
      createdAt: mockAt,
      updatedAt: mockAt,
      user: { name: "Asha" },
      ...over,
    }),
);
let mockRoot: Record<string, unknown> = vi.hoisted(() => ({}));
let mockChildren: unknown[] = vi.hoisted(() => []);

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    payment: {
      findUnique: vi.fn(async function () {
        return {
          ...mockPayment("0190a000-0000-7000-8000-000000000001", mockRoot),
          childPayments: mockChildren,
        };
      }),
    },
    paymentLeg: { findMany: mockFindMany("paymentLeg", () => []) },
    refund: {
      findMany: mockFindMany("refund", () =>
        Array.from({ length: 51 }, (_, i) => mockRefundRow(i)),
      ),
    },
    dispute: {
      findMany: vi.fn(async () => {
        throw new Error("boom");
      }),
    },
    ledgerTransaction: {
      findMany: mockFindMany("ledgerTransaction", () => []),
    },
    expertEarnings: {
      findMany: mockFindMany("expertEarnings", () => []),
    },
    consumerInvoice: { findMany: mockFindMany("consumerInvoice", () => []) },
    supportCase: { findMany: mockFindMany("supportCase", () => []) },
    opsActionLog: { findMany: mockFindMany("opsActionLog", () => []) },
    systemEvent: { findMany: mockFindMany("systemEvent", () => []) },
    parkedCapture: { findMany: mockFindMany("parkedCapture", () => []) },
  },
}));

const mockRequirePage = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth-guard", () => ({
  requireBackofficePage: (...a: unknown[]) => mockRequirePage(...a),
}));
vi.mock("@/components/dashboard/backoffice/EntityTraceView", () => ({
  EntityTraceView: () => null,
}));

import TracePage from "@/app/dashboard/(backoffice)/[tree]/trace/page";
import {
  bookingStepLabel,
  enumWords,
  mergeTimeline,
  readEntityTrace,
  TRACE_PAYMENT_CAP,
  TRACE_ROW_CAP,
} from "@/lib/backoffice/entity-trace";
import type { TraceRow } from "@/lib/backoffice/entity-trace-types";

const row = (over: Partial<TraceRow>): TraceRow => ({
  key: "k",
  at: "2026-10-01T10:00:00.000Z",
  source: "payment",
  status: "s",
  amountPaise: null,
  currency: null,
  actor: null,
  detail: null,
  entityId: "e",
  sentryHref: null,
  ...over,
});

beforeEach(() => {
  for (const key of Object.keys(calls)) delete calls[key];
  mockRoot = {};
  mockChildren = [];
});

it("merges oldest first, breaks ties by source order then key, and drops duplicates and bad dates", () => {
  const merged = mergeTimeline([
    row({ key: "b", at: "2026-10-02T00:00:00.000Z" }),
    row({ key: "refund", source: "refund" }),
    row({ key: "pay", source: "payment" }),
    row({ key: "pay", source: "payment", status: "duplicate" }),
    row({ key: "bad", at: "not a date" }),
  ]);
  expect(merged.map((r) => r.key)).toEqual(["pay", "refund", "b"]);
  expect(merged[0].status).toBe("s");
});

it("caps every source, reports the cut and a failure, and scopes staff reads", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const trace = await readEntityTrace({
    kind: "payment",
    id: "0190a000-0000-7000-8000-000000000001",
    viewer: { userId: "staff_1", role: "STAFF", seesSystemEvents: false },
  });
  for (const model of [
    "paymentLeg",
    "refund",
    "ledgerTransaction",
    "expertEarnings",
    "consumerInvoice",
    "opsActionLog",
  ]) {
    expect(calls[model]?.[0]).toMatchObject({ take: TRACE_ROW_CAP + 1 });
  }
  expect(calls.supportCase?.[0]).toMatchObject({ take: 11 });
  expect(calls.opsActionLog?.[0]).toMatchObject({
    where: { actorUserId: "staff_1" },
  });
  expect(calls.systemEvent).toBeUndefined();
  const report = (s: string) => trace?.sources.find((r) => r.source === s);
  expect(report("refund")).toMatchObject({ truncated: true, rows: 100 });
  expect(report("dispute")).toMatchObject({ failed: true });
  expect(trace?.rows.length).toBeGreaterThan(100);
});

it("reports the payment source as cut past the child-payment cap and keeps a zero amount", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  mockRoot = { refundOwedPaise: 0, refundOwedAt: mockAt };
  mockChildren = Array.from({ length: TRACE_PAYMENT_CAP + 1 }, (_, i) =>
    mockPayment(`child_${i}`, {
      parentPaymentId: "0190a000-0000-7000-8000-000000000001",
    }),
  );
  const trace = await readEntityTrace({
    kind: "payment",
    id: "0190a000-0000-7000-8000-000000000001",
    viewer: { userId: "admin_1", role: "ADMIN", seesSystemEvents: false },
  });
  const report = trace?.sources.find((r) => r.source === "payment");
  expect(report?.truncated).toBe(true);
  const ids = new Set(
    trace?.rows.filter((r) => r.source === "payment").map((r) => r.entityId),
  );
  expect(ids.size).toBe(TRACE_PAYMENT_CAP + 1);
  expect(
    trace?.rows.find(
      (r) =>
        r.key === "payment:0190a000-0000-7000-8000-000000000001:refund-owed",
    )?.amountPaise,
  ).toBe(0);
});

it("names the settlement currency on every row with an amount, though no row stores one", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  mockRoot = { refundOwedPaise: 2500, refundOwedAt: mockAt };
  const trace = await readEntityTrace({
    kind: "payment",
    id: "0190a000-0000-7000-8000-000000000001",
    viewer: { userId: "admin_1", role: "ADMIN", seesSystemEvents: false },
  });
  const priced = trace?.rows.filter((r) => r.amountPaise !== null) ?? [];
  expect(new Set(priced.map((r) => r.source))).toEqual(
    new Set(["payment", "refund"]),
  );
  expect(priced.filter((r) => r.currency !== "INR")).toEqual([]);
});

it("gates the page on the Payments tab's surface", async () => {
  mockRequirePage.mockResolvedValue({
    session: { user: { id: "staff_1" } },
    cap: { role: "STAFF", audience: "STAFF" },
  });
  await TracePage({
    params: Promise.resolve({ tree: "staff" }),
    searchParams: Promise.resolve({}),
  });
  expect(mockRequirePage).toHaveBeenCalledWith("payments.read", "staff");
});

it("names booking steps and statuses in words, not enum names", () => {
  expect(
    bookingStepLabel("RESCHEDULE_REQUEST", "PENDING_REVIEW", "DECLINED"),
  ).toBe("Reschedule request: pending review → declined");
  expect(bookingStepLabel("CONSULTATION", null, "CREATED")).toBe(
    "Consultation: created",
  );
  // Acronyms keep their capitals inside a sentence.
  expect(enumWords("UPI_COLLECT")).toBe("UPI collect");
});
