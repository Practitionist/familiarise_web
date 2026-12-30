/** @vitest-environment node */

import { afterEach, beforeEach, expect, it, vi } from "vitest";
const mockFindMany = vi.hoisted(() => vi.fn());
const mockReadHolding = vi.hoisted(() => vi.fn());
const mockApplyCapture = vi.hoisted(() => vi.fn());
const mockOutstanding = vi.hoisted(() => vi.fn());
const mockNotify = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => []));
const mockTx = vi.hoisted(() => ({
  // The bank took no payment back.
  dispute: { count: vi.fn(async () => 0) },
  ledgerTransaction: { count: vi.fn(async () => 0) },
  organizationInvoice: {
    updateMany: vi.fn(async function () {
      return { count: 1 };
    }),
  },
  orgAuditLog: {
    create: vi.fn(async function () {
      return {};
    }),
  },
}));
const mockTransaction = vi.hoisted(() =>
  vi.fn(async (run: (tx: typeof mockTx) => unknown) => run(mockTx)),
);

vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    organizationInvoice: {
      findMany: (...args: unknown[]) => mockFindMany(...args),
    },
    $transaction: (run: (tx: typeof mockTx) => unknown) => mockTransaction(run),
  },
}));
vi.mock("@/lib/feature-flags", () => ({ ENABLE_DUNNING_SUSPEND: true }));
vi.mock("@/lib/cron/with-cron-lock", async () => ({
  withCronLock: (
    await vi.importActual<typeof import("../fixtures/lock-mocks")>(
      "../fixtures/lock-mocks",
    )
  ).runWithLease,
}));
vi.mock("@/lib/db/serializable-retry", () => ({
  withSerializableRetry: (run: () => unknown) => run(),
}));
vi.mock("@/lib/payments/core/razorpay", () => ({
  readRazorpayOrderHolding: (...args: unknown[]) => mockReadHolding(...args),
}));
const mockPark = vi.hoisted(() => vi.fn());
vi.mock("@/lib/payments/webhooks/unapplied-capture", () => ({
  parkUnappliedCapture: (...args: unknown[]) => mockPark(...args),
}));
vi.mock("@/lib/payments/billing/invoice-balance", () => ({
  invoiceOutstandingPaise: (...args: unknown[]) => mockOutstanding(...args),
}));
vi.mock("@/lib/payments/billing/org-invoice-settlement", () => ({
  applyOrgInvoiceCapture: (...args: unknown[]) => mockApplyCapture(...args),
}));
vi.mock("@/lib/novu/org-workflows", () => ({
  notifyOrgInvoiceOverdue: (...args: unknown[]) => mockNotify(...args),
  rosterForOrg: vi.fn(async () => []),
  VISIBILITY_ROLES: [],
}));
vi.mock("@/lib/novu/outbox", () => ({ attemptTrigger: vi.fn() }));
vi.mock("@/lib/email", () => ({
  attemptStaged: vi.fn(),
  EMAIL_BUDGET_MS: { JOB: 1 },
  MONEY_EMAIL_TYPES: { ORG_INVOICE_OVERDUE: "ORG_INVOICE_OVERDUE" },
  stageOrgInvoiceOverdueEmail: vi.fn(async () => []),
}));

import { runDunning } from "@/jobs/billing/dunning";
import { ForeignCaptureError } from "@/lib/payments/validation/currency-guards";
import { AUDIT_ACTIONS } from "@/lib/enterprise/audit-actions";

const candidate = {
  id: "inv-1",
  organizationId: "org-1",
  providerPaymentOrderId: "order_1",
  invoiceNumber: "INV-1",
  totalPaise: 100_000,
  displayCurrency: "INR",
  dueDate: new Date("2026-09-01T00:00:00Z"),
  organization: { name: "Org" },
};
let mockNow: number;

beforeEach(() => {
  vi.clearAllMocks();
  mockNow = Date.parse("2026-10-26T00:00:00Z");
  vi.spyOn(Date, "now").mockImplementation(() => mockNow);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  mockFindMany
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([candidate]);
  mockReadHolding.mockResolvedValue({ kind: "empty" });
  mockOutstanding.mockResolvedValue(100_000);
  mockApplyCapture.mockResolvedValue({
    kind: "PAID",
    settled: { organizationId: "org-1", invoiceNumber: "INV-1" },
  });
  mockTx.organizationInvoice.updateMany.mockResolvedValue({ count: 1 });
});
afterEach(() => vi.restoreAllMocks());

it("recovers a lost capture through canonical settlement before suspension", async () => {
  mockReadHolding.mockResolvedValue({
    kind: "captured",
    paymentId: "pay_1",
    amountPaise: 100_000,
    startedAt: new Date("2026-10-20T06:30:00.000Z"),
  });

  const result = await runDunning({ limit: 5 });

  expect(result).toMatchObject({ suspended: 0, failed: 0 });
  expect(mockReadHolding).toHaveBeenCalledWith("order_1", 5_000);
  expect(mockApplyCapture).toHaveBeenCalledWith(mockTx, {
    invoiceId: "inv-1",
    gatewayPaymentId: "pay_1",
    gatewayOrderId: "order_1",
    capturedPaise: 100_000,
    captureTime: {
      kind: "payment_started",
      at: new Date("2026-10-20T06:30:00.000Z"),
    },
    notesOrganizationId: "org-1",
  });
  expect(mockTx.orgAuditLog.create).toHaveBeenCalledWith(
    expect.objectContaining({
      data: expect.objectContaining({
        action: AUDIT_ACTIONS.INVOICE.INVOICE_PAID,
      }),
    }),
  );
  expect(mockTx.organizationInvoice.updateMany).not.toHaveBeenCalled();
  expect(mockNotify).not.toHaveBeenCalled();
});

it("parks a capture not in INR and holds the suspension for a person", async () => {
  const captures = [{ paymentId: "pay_usd", amount: 900, currency: "USD" }];
  mockReadHolding.mockRejectedValue(
    new ForeignCaptureError("order_1", captures),
  );

  expect(await runDunning({ limit: 5 })).toMatchObject({
    suspended: 0,
    failed: 1,
  });
  expect(mockPark).toHaveBeenCalledWith(
    mockTx,
    expect.objectContaining({
      gatewayPaymentId: "pay_usd",
      currency: "USD",
      reason: "NOT_INR",
    }),
  );
  expect(mockApplyCapture).not.toHaveBeenCalled();
});

it("starts the suspension admission budget after reminder work", async () => {
  const reminder = {
    ...candidate,
    markedOverdueAt: new Date("2026-09-01T00:00:00Z"),
    lastDunningReminderAt: null,
    dunningReminderCount: 2,
  };
  mockFindMany
    .mockReset()
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([reminder])
    .mockResolvedValueOnce([candidate]);
  mockNotify.mockImplementationOnce(async () => {
    mockNow += 11_000;
    return [];
  });

  const result = await runDunning({ limit: 5 });

  expect(result).toMatchObject({ remindersSent: 1, suspended: 1, failed: 0 });
  expect(mockReadHolding).toHaveBeenCalledWith("order_1", 5_000);
  expect(mockTx.organizationInvoice.updateMany).toHaveBeenCalledWith(
    expect.objectContaining({
      where: expect.objectContaining({ id: "inv-1", status: "OVERDUE" }),
    }),
  );
});

it("checks net debt on the transaction client and CASes the inspected order", async () => {
  const result = await runDunning({ limit: 5 });

  expect(result).toMatchObject({ suspended: 1, failed: 0 });
  expect(mockOutstanding).toHaveBeenCalledWith(mockTx, "inv-1");
  expect(mockTx.organizationInvoice.updateMany).toHaveBeenCalledWith({
    where: {
      id: "inv-1",
      status: "OVERDUE",
      dunningSuspendedAt: null,
      providerPaymentOrderId: "order_1",
    },
    data: { dunningSuspendedAt: expect.any(Date) },
  });
});

it.each(["live", "unavailable", "unapplied"])(
  "holds suspension when the provider evidence is %s",
  async (mode) => {
    if (mode === "unavailable") {
      mockReadHolding.mockRejectedValue(new Error("provider unavailable"));
    } else if (mode === "live") {
      mockReadHolding.mockResolvedValue({ kind: "live" });
    } else {
      mockReadHolding.mockResolvedValue({
        kind: "captured",
        paymentId: "pay_1",
        amountPaise: 118_000,
      });
      mockApplyCapture.mockResolvedValue({
        kind: "UNAPPLIED",
        reason: "AMOUNT_MISMATCH",
      });
    }

    const result = await runDunning({ limit: 5 });

    expect(result).toMatchObject({ suspended: 0, failed: 1 });
    expect(mockTx.organizationInvoice.updateMany).not.toHaveBeenCalled();
    expect(mockNotify).not.toHaveBeenCalled();
  },
);

it("does not suspend a fully credited invoice", async () => {
  mockOutstanding.mockResolvedValue(0);

  const result = await runDunning({ limit: 5 });

  expect(result.suspended).toBe(0);
  expect(mockTx.organizationInvoice.updateMany).not.toHaveBeenCalled();
  expect(mockNotify).not.toHaveBeenCalled();
});

it("does not notify suspension when a concurrent checkout changes the order", async () => {
  mockTx.organizationInvoice.updateMany.mockResolvedValue({ count: 0 });

  const result = await runDunning({ limit: 5 });

  expect(result.suspended).toBe(0);
  expect(mockTx.orgAuditLog.create).not.toHaveBeenCalled();
  expect(mockNotify).not.toHaveBeenCalled();
});

it("stops admitting suspension reads after the bounded deadline", async () => {
  mockFindMany.mockReset();
  mockFindMany
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([])
    .mockImplementationOnce(async () => {
      mockNow += 11_000;
      return [candidate];
    });

  const result = await runDunning({ limit: 5 });

  expect(result).toMatchObject({ suspended: 0, failed: 1 });
  expect(mockReadHolding).not.toHaveBeenCalled();
  expect(mockTransaction).not.toHaveBeenCalled();
});
