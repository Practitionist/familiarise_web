/**
 * @vitest-environment node
 */

// Invariant: an un-invoiced SUCCEEDED consumer payment is minted by a bounded, rotating slice, and a missing GSTIN is one config skip.

import { beforeEach, expect, it, vi } from "vitest";
const mockSupplier = vi.hoisted(() => vi.fn());
const mockMint = vi.hoisted(() => vi.fn());
const mockFindMany = vi.hoisted(() => vi.fn());
const mockFindFirst = vi.hoisted(() => vi.fn());
const mockCapture = vi.hoisted(() => vi.fn());

vi.mock("@/lib/pdf/supplier", async () => ({
  ...(await vi.importActual<typeof import("@/lib/pdf/supplier")>(
    "@/lib/pdf/supplier",
  )),
  platformSupplierForJob: () => mockSupplier(),
}));
vi.mock("@/lib/payments/billing/consumer-invoice", async () => ({
  ...(await vi.importActual<
    typeof import("@/lib/payments/billing/consumer-invoice")
  >("@/lib/payments/billing/consumer-invoice")),
  mintConsumerInvoice: (_tx: unknown, args: { paymentId: string }) =>
    mockMint(args.paymentId),
}));
vi.mock("@/lib/cron/with-cron-lock", async () => ({
  withCronLock: (
    await vi.importActual<typeof import("../fixtures/lock-mocks")>(
      "../fixtures/lock-mocks",
    )
  ).runWithLease,
}));
vi.mock("@/lib/observability/report", () => ({
  reportSentryError: (...a: unknown[]) => mockCapture(...a),
  reportSentryMessage: (...a: unknown[]) => mockCapture(...a),
}));
vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    payment: {
      findMany: (...a: unknown[]) => mockFindMany(...a),
      findFirst: (...a: unknown[]) => mockFindFirst(...a),
    },
    $transaction: (fn: (tx: unknown) => unknown) => fn({}),
  },
}));

import { CONSUMER_INVOICEABLE_PAYMENT_WHERE } from "@/lib/payments/billing/consumer-invoice";
import { healConsumerInvoices } from "@/lib/payments/billing/consumer-invoice-healer";

const now = new Date("2026-10-26T01:50:00.000Z");
const ids = (...xs: string[]) => xs.map((id) => ({ id }));

beforeEach(() => {
  vi.clearAllMocks();
  mockSupplier.mockReturnValue({ gstin: "29ABCDE1234F1Z5" });
});

it("skips without reading payments when PLATFORM_GSTIN is unset", async () => {
  mockSupplier.mockReturnValue(null);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const result = await healConsumerInvoices({ limit: 25, now });
  expect(result.skipped).toBe("PLATFORM_GSTIN not configured");
  expect(mockFindMany).not.toHaveBeenCalled();
  expect(mockCapture).not.toHaveBeenCalled();
});

it("mints from the pivot, wraps around, and treats a lost mint race as done", async () => {
  mockFindMany
    .mockResolvedValueOnce(ids("p-m", "p-z"))
    .mockResolvedValueOnce(ids("p-a"));
  mockMint
    .mockResolvedValueOnce({ consumerInvoiceId: "inv-1" })
    .mockResolvedValueOnce({ consumerInvoiceId: null })
    .mockRejectedValueOnce({ code: "P2002", meta: { target: ["paymentId"] } });

  const result = await healConsumerInvoices({ limit: 3, now, pivot: "p-m" });

  expect(result).toEqual({ scanned: 3, minted: 1, declined: 1, failed: 0 });
  const [head, tail] = mockFindMany.mock.calls.map((c) => c[0]);
  expect(head.where).toMatchObject({
    ...CONSUMER_INVOICEABLE_PAYMENT_WHERE,
    paymentStatus: "SUCCEEDED",
    consumerInvoice: null,
    // A refunded supply is left to ops: an invoice alone would overstate output tax.
    refunds: { none: { status: { in: ["PENDING", "SUCCEEDED"] } } },
    id: { gte: "p-m" },
  });
  // No age limit: a payment of any age with no invoice is still owed one.
  expect(head.where).not.toHaveProperty("createdAt");
  expect(tail.where.id).toEqual({ lt: "p-m" });
  expect(tail.take).toBe(1);
  expect(mockCapture).not.toHaveBeenCalled();
});

it("reports failed mints once per run, not once per payment", async () => {
  mockFindMany.mockResolvedValueOnce(ids("p-1", "p-2"));
  mockMint.mockRejectedValue(new Error("db down"));
  const result = await healConsumerInvoices({ limit: 2, now, pivot: "p-0" });
  expect(result.failed).toBe(2);
  expect(mockCapture).toHaveBeenCalledTimes(1);
});

it("starts from a v7 pivot between the oldest payment to heal and now, so the read lands among the cohort's ids", async () => {
  // A payment of 200 days ago, past the old 90-day lookback.
  const oldest = new Date(now.getTime() - 200 * 86_400_000);
  mockFindFirst.mockResolvedValue({ createdAt: oldest });
  mockFindMany.mockResolvedValue([]);
  await healConsumerInvoices({ limit: 5, now });
  expect(mockFindFirst.mock.calls[0][0]).toMatchObject({
    orderBy: { createdAt: "asc" },
  });
  const pivot: string = mockFindMany.mock.calls[0][0].where.id.gte;
  expect(pivot).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7000-8000-000000000000$/);
  const ms = Number.parseInt(pivot.replaceAll("-", "").slice(0, 12), 16);
  expect(ms).toBeGreaterThanOrEqual(oldest.getTime());
  expect(ms).toBeLessThanOrEqual(now.getTime());
});

it("reads nothing more when no payment is owed an invoice", async () => {
  mockFindFirst.mockResolvedValue(null);
  const result = await healConsumerInvoices({ limit: 5, now });
  expect(result).toEqual({ scanned: 0, minted: 0, declined: 0, failed: 0 });
  expect(mockFindMany).not.toHaveBeenCalled();
});
