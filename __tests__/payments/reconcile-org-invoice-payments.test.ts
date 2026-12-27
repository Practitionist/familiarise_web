/**
 * @vitest-environment node
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
const mockFindMany = vi.hoisted(() => vi.fn());
const mockTransaction = vi.hoisted(() => vi.fn());
const mockReadHolding = vi.hoisted(() => vi.fn());
const mockFetchOrder = vi.hoisted(() => vi.fn());
const mockRetire = vi.fn();
const mockApplyCapture = vi.hoisted(() => vi.fn());
const mockAttemptNotices = vi.hoisted(() => vi.fn());
const mockReadCheckpoint = vi.hoisted(() => vi.fn());
const mockReport = vi.hoisted(() => vi.fn());
const mockStandingFinding = vi.hoisted(() =>
  vi.fn(async (args: { ids: string[] }, report: () => void) => {
    if (args.ids.length === 0) return false;
    report();
    return true;
  }),
);
const mockWithCronLock = vi.hoisted(() =>
  vi.fn(
    async (
      _name: string,
      _options: unknown,
      run: (lease: { signal: AbortSignal }) => Promise<unknown>,
    ) => run({ signal: new AbortController().signal }),
  ),
);
const mockTx = {
  orgAuditLog: { create: vi.fn() },
  organizationInvoice: { updateMany: mockRetire },
};

vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    organizationInvoice: {
      findMany: (...args: unknown[]) => mockFindMany(...args),
    },
    // Nothing was parked on any order.
    parkedCapture: { findMany: async () => [] },
    $transaction: (...args: unknown[]) => mockTransaction(...args),
  },
}));
vi.mock("@/lib/cron/with-cron-lock", () => ({
  LONG_JOB_TTL_MS: 35 * 60 * 1000,
  readJobCheckpoint: (...args: unknown[]) => mockReadCheckpoint(...args),
  withCronLock: (
    name: string,
    options: unknown,
    run: (lease: { signal: AbortSignal }) => Promise<unknown>,
  ) => mockWithCronLock(name, options, run),
}));
vi.mock("@/lib/db/serializable-retry", () => ({
  withSerializableRetry: (run: () => Promise<unknown>) => run(),
}));
vi.mock("@/lib/payments/core/razorpay", () => ({
  fetchRazorpayOrder: (...args: unknown[]) => mockFetchOrder(...args),
  readRazorpayOrderHolding: (...args: unknown[]) => mockReadHolding(...args),
}));
vi.mock("@/lib/payments/billing/org-invoice-settlement", () => ({
  applyOrgInvoiceCapture: (...args: unknown[]) => mockApplyCapture(...args),
  attemptSettledInvoiceNotices: (...args: unknown[]) =>
    mockAttemptNotices(...args),
}));
vi.mock("@/lib/observability/report", () => ({
  reportSentryError: (...args: unknown[]) => mockReport(...args),
}));
vi.mock("@/lib/observability/standing-finding", () => ({
  reportStandingFinding: (args: { ids: string[] }, report: () => void) =>
    mockStandingFinding(args, report),
}));

import { reconcileOrgInvoicePayments } from "@/lib/payments/billing/reconcile-invoice-payments";

const invoice = (id: string) => ({
  id,
  organizationId: "org-1",
  status: "ISSUED",
  providerPaymentOrderId: `order_${id}`,
});

function rowsAfter(afterId: string | undefined, take: number) {
  const all = [invoice("a"), invoice("b"), invoice("c")];
  return all.filter((row) => !afterId || row.id > afterId).slice(0, take);
}

beforeEach(() => {
  vi.clearAllMocks();
  mockReadCheckpoint.mockResolvedValue(null);
  mockRetire.mockResolvedValue({ count: 0 });
  mockFetchOrder.mockResolvedValue(null);
  mockTx.orgAuditLog.create.mockResolvedValue({});
  mockTransaction.mockImplementation((run: (tx: typeof mockTx) => unknown) =>
    run(mockTx),
  );
  mockFindMany.mockImplementation(
    ({ where, take }: { where: { id?: { gt: string } }; take: number }) =>
      rowsAfter(where.id?.gt, take),
  );
});

describe("reconcileOrgInvoicePayments", () => {
  it("includes retained bank-paid pointers and retires an accounted capture only by exact paid-order CAS", async () => {
    mockFindMany.mockResolvedValue([{ ...invoice("a"), status: "PAID" }]);
    mockReadHolding.mockResolvedValue({
      kind: "captured",
      paymentId: "pay_bank_race",
      amountPaise: 100_000,
    });
    mockApplyCapture.mockResolvedValue({
      kind: "UNAPPLIED",
      reason: "INVOICE_NOT_PAYABLE",
    });
    mockRetire.mockResolvedValue({ count: 1 });
    const result = await reconcileOrgInvoicePayments({ limit: 1 });
    expect(result).toMatchObject({
      success: true,
      captured: 1,
      unapplied: 1,
      paid: 0,
    });
    expect(mockFindMany.mock.calls[0][0].where.status.in).toContain("PAID");
    expect(mockRetire).toHaveBeenCalledWith({
      where: {
        id: "a",
        organizationId: "org-1",
        status: "PAID",
        providerPaymentOrderId: "order_a",
      },
      data: { providerPaymentOrderId: null },
    });
    expect(mockApplyCapture.mock.invocationCallOrder[0]).toBeLessThan(
      mockRetire.mock.invocationCallOrder[0],
    );
    expect(mockTx.orgAuditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: "INVOICE_PAYMENT_ORDER_RETIRED",
        }),
      }),
    );
  });

  it("does not clear a paid pointer before captured liability commits", async () => {
    mockFindMany.mockResolvedValue([{ ...invoice("a"), status: "PAID" }]);
    mockReadHolding.mockResolvedValue({
      kind: "captured",
      paymentId: "pay_a",
      amountPaise: 100_000,
    });
    mockApplyCapture.mockRejectedValueOnce(new Error("ledger unavailable"));
    expect(await reconcileOrgInvoicePayments({ limit: 1 })).toMatchObject({
      success: false,
      failed: 1,
    });
    expect(mockRetire).not.toHaveBeenCalled();
  });

  it("does not erase a successor order or audit a lost retirement CAS", async () => {
    mockFindMany.mockResolvedValue([{ ...invoice("a"), status: "PAID" }]);
    mockReadHolding.mockResolvedValue({
      kind: "captured",
      paymentId: "pay_a",
      amountPaise: 100_000,
    });
    mockApplyCapture.mockResolvedValue({ kind: "ALREADY_APPLIED" });
    mockRetire.mockResolvedValue({ count: 0 });
    expect(await reconcileOrgInvoicePayments({ limit: 1 })).toMatchObject({
      success: true,
    });
    expect(mockRetire.mock.calls[0][0].where.providerPaymentOrderId).toBe(
      "order_a",
    );
    expect(mockTx.orgAuditLog.create).not.toHaveBeenCalled();
  });

  it.each(["live", "error"])(
    "keeps a bank-paid order after a %s payment read",
    async (kind) => {
      mockFindMany.mockResolvedValue([{ ...invoice("a"), status: "PAID" }]);
      if (kind === "error")
        mockReadHolding.mockRejectedValueOnce(new Error("read timeout"));
      else mockReadHolding.mockResolvedValueOnce({ kind: "live" });
      await reconcileOrgInvoicePayments({ limit: 1 });
      expect(mockRetire).not.toHaveBeenCalled();
      expect(mockTx.orgAuditLog.create).not.toHaveBeenCalled();
    },
  );

  it.each(["paid", "missing"])(
    "keeps an apparently empty bank-paid order when the order is %s",
    async (state) => {
      mockFindMany.mockResolvedValue([{ ...invoice("a"), status: "PAID" }]);
      mockReadHolding.mockResolvedValueOnce({ kind: "empty" });
      mockFetchOrder.mockResolvedValueOnce(
        state === "missing"
          ? null
          : {
              id: "order_a",
              status: "paid",
              currency: "INR",
              notes: {
                type: "invoice_payment",
                invoiceId: "a",
                organizationId: "org-1",
              },
            },
      );
      expect(await reconcileOrgInvoicePayments({ limit: 1 })).toMatchObject({
        success: false,
        failed: 1,
      });
      expect(mockRetire).not.toHaveBeenCalled();
    },
  );

  it("retires an empty bank-paid order only after confirming its identity and unpaid status", async () => {
    mockFindMany.mockResolvedValue([{ ...invoice("a"), status: "PAID" }]);
    mockReadHolding.mockResolvedValueOnce({ kind: "empty" });
    mockFetchOrder.mockResolvedValueOnce({
      id: "order_a",
      status: "created",
      currency: "INR",
      notes: {
        type: "invoice_payment",
        invoiceId: "a",
        organizationId: "org-1",
      },
    });
    mockRetire.mockResolvedValue({ count: 1 });
    expect(await reconcileOrgInvoicePayments({ limit: 1 })).toMatchObject({
      success: true,
      empty: 1,
    });
    expect(mockFetchOrder.mock.invocationCallOrder[0]).toBeLessThan(
      mockRetire.mock.invocationCallOrder[0],
    );
    expect(mockApplyCapture).not.toHaveBeenCalled();
  });

  it("passes a captured INR payment through canonical settlement and leaves staged notices to relays", async () => {
    mockReadHolding.mockResolvedValue({
      kind: "captured",
      paymentId: "pay_a",
      amountPaise: 100_000,
      startedAt: new Date("2026-03-31T18:20:00.000Z"),
    });
    const settled = {
      organizationId: "org-1",
      invoiceNumber: "N",
      bells: [],
      emails: [],
    };
    mockApplyCapture.mockResolvedValue({ kind: "PAID", settled });

    const result = await reconcileOrgInvoicePayments({ limit: 1 });

    expect(result).toMatchObject({
      success: true,
      scanned: 1,
      captured: 1,
      paid: 1,
      checkpoint: "a",
    });
    expect(mockTransaction).toHaveBeenCalledTimes(1);
    expect(mockApplyCapture).toHaveBeenCalledWith(mockTx, {
      invoiceId: "a",
      gatewayPaymentId: "pay_a",
      gatewayOrderId: "order_a",
      capturedPaise: 100_000,
      captureTime: {
        kind: "payment_started",
        at: new Date("2026-03-31T18:20:00.000Z"),
      },
      notesOrganizationId: "org-1",
    });
    expect(mockReadHolding).toHaveBeenCalledWith("order_a", 5_000);
    expect(mockAttemptNotices).not.toHaveBeenCalled();
  });

  it.each([
    ["live", { kind: "live" }],
    ["empty", { kind: "empty" }],
  ])(
    "leaves a %s order unsettled while rotating its checkpoint",
    async (_name, holding) => {
      mockFindMany.mockResolvedValueOnce([invoice("b")]);
      mockReadCheckpoint.mockResolvedValue("a");
      mockReadHolding.mockResolvedValue(holding);

      const result = await reconcileOrgInvoicePayments({ limit: 1 });

      expect(result).toMatchObject({
        success: true,
        scanned: 1,
        checkpoint: "b",
      });
      expect(result.live + result.empty).toBe(1);
      expect(mockReadHolding).toHaveBeenCalledWith("order_b", 5_000);
      expect(mockApplyCapture).not.toHaveBeenCalled();
    },
  );

  it("rotates past a failing head row and reaches it again after wrapping", async () => {
    const twoRows = [invoice("a"), invoice("b")];
    mockFindMany.mockImplementation(
      ({ where, take }: { where: { id?: { gt: string } }; take: number }) =>
        twoRows
          .filter((row) => !where.id?.gt || row.id > where.id.gt)
          .slice(0, take),
    );
    mockReadHolding
      .mockRejectedValueOnce(new Error("temporary Razorpay read failure"))
      .mockResolvedValueOnce({ kind: "live" })
      .mockRejectedValueOnce(new Error("temporary Razorpay read failure"));

    const first = await reconcileOrgInvoicePayments({ limit: 1 });
    expect(first).toMatchObject({ success: false, failed: 1, checkpoint: "a" });

    mockReadCheckpoint.mockResolvedValue("a");
    const second = await reconcileOrgInvoicePayments({ limit: 1 });
    expect(second).toMatchObject({ success: true, live: 1, checkpoint: "b" });

    mockReadCheckpoint.mockResolvedValue("b");
    const third = await reconcileOrgInvoicePayments({ limit: 1 });
    const lastQuery = mockFindMany.mock.calls.at(-1)?.[0] as {
      where: Record<string, unknown>;
    };
    expect(lastQuery.where).not.toHaveProperty("id");
    expect(third).toMatchObject({ success: false, failed: 1, checkpoint: "a" });
    expect(mockReport).toHaveBeenCalledTimes(2);
  });

  it("records captured liability for operator review without retrying a second charge", async () => {
    mockFindMany.mockResolvedValueOnce([invoice("a")]);
    mockReadHolding.mockResolvedValue({
      kind: "captured",
      paymentId: "pay_mismatch",
      amountPaise: 50_000,
    });
    mockApplyCapture.mockResolvedValue({
      kind: "UNAPPLIED",
      reason: "AMOUNT_MISMATCH",
    });

    const result = await reconcileOrgInvoicePayments({ limit: 1 });

    expect(result).toMatchObject({
      success: true,
      captured: 1,
      unapplied: 1,
      checkpoint: "a",
    });
    expect(result.errors[0]).toContain("AMOUNT_MISMATCH");
    expect(mockAttemptNotices).not.toHaveBeenCalled();
    expect(mockStandingFinding).toHaveBeenCalledWith(
      expect.objectContaining({
        key: "reconcile-org-invoice-payments",
        ids: ["a"],
      }),
      expect.any(Function),
    );
    expect(mockReport).toHaveBeenCalledTimes(1);
  });

  it("does not start a gateway read after the admission deadline", async () => {
    mockFindMany.mockResolvedValueOnce([invoice("a")]);
    const priorStartedAt = Date.now() - 20_000;

    const result = await reconcileOrgInvoicePayments({
      limit: 1,
      startedAt: priorStartedAt,
    });

    expect(result).toMatchObject({
      success: false,
      scanned: 0,
      checkpoint: null,
    });
    expect(mockReadHolding).not.toHaveBeenCalled();
  });

  it("does not call an empty cohort a stalled worker after the deadline", async () => {
    mockFindMany.mockResolvedValue([]);
    const result = await reconcileOrgInvoicePayments({
      startedAt: Date.now() - 20_000,
    });
    expect(result).toMatchObject({ success: true, scanned: 0, errors: [] });
    expect(mockReadHolding).not.toHaveBeenCalled();
  });

  it("accepts an already-applied capture without duplicating the paid audit or notices", async () => {
    mockFindMany.mockResolvedValueOnce([invoice("a")]);
    mockReadHolding.mockResolvedValue({
      kind: "captured",
      paymentId: "pay_a",
      amountPaise: 100_000,
    });
    mockApplyCapture.mockResolvedValue({ kind: "ALREADY_APPLIED" });
    const result = await reconcileOrgInvoicePayments();
    expect(result).toMatchObject({
      success: true,
      captured: 1,
      paid: 0,
      checkpoint: "a",
    });
    expect(mockTx.orgAuditLog.create).not.toHaveBeenCalled();
    expect(mockAttemptNotices).not.toHaveBeenCalled();
  });
});
