/**
 * A digital product capture either settles its purchase atomically (purchase,
 * Payment, CARD leg, purchase link, earnings, receipt staging) or is staged
 * under the auto-refund marker and refunded after commit; a capture on a
 * failed attempt's order is recovered by the sweep; a full refund revokes the
 * entitlement by its explicit purchase link, never by "appointment-less".
 * The settle stamps the source the purchase was minted under on its Payment and
 * records an expert's buyer relationship on the first paid sale. A capture on a
 * failed order settles only at the price still on sale; otherwise it is refunded.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
const mockTx = vi.hoisted(() => ({
  $executeRaw: vi.fn(),
  digitalProduct: { findFirst: vi.fn(), findUnique: vi.fn() },
  organization: { updateMany: vi.fn() },
  digitalProductPurchase: {
    findUnique: vi.fn(),
    findFirst: vi.fn(),
    updateMany: vi.fn(),
  },
  payment: {
    findUnique: vi.fn(),
    findUniqueOrThrow: vi.fn(),
    create: vi.fn(),
    updateMany: vi.fn(),
  },
  paymentLeg: { updateMany: vi.fn(), create: vi.fn() },
  expertCustomerRelationship: { createMany: vi.fn() },
  user: { findUnique: vi.fn() },
  expertEarnings: { findFirst: vi.fn() },
  organizationEarnings: { findFirst: vi.fn() },
  ledgerTransaction: { findUnique: vi.fn() },
}));
const mockSettleMarker = vi.hoisted(() => vi.fn());
const mockRefund = vi.hoisted(() => vi.fn());
const mockCreateEarnings = vi.hoisted(() => vi.fn());
const mockMintInvoice = vi.hoisted(() => vi.fn());
const mockStageReceipt = vi.hoisted(() => vi.fn());
const mockFlushReceipt = vi.hoisted(() => vi.fn());
const mockPurchaseRow = vi.hoisted(() => ({ status: "PENDING" }));
const mockHolding = vi.hoisted(() => vi.fn());
const mockPaymentLookup = vi.hoisted(() => vi.fn());

vi.mock("../../lib/payments/ledger/unapplied-receipts", () => ({
  postUnappliedReceipt: vi.fn(),
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    $transaction: (cb: (tx: typeof mockTx) => Promise<unknown>) => cb(mockTx),
    payment: {
      findUnique: (...a: unknown[]) => mockPaymentLookup(...a),
      updateMany: (...a: unknown[]) => mockSettleMarker(...a),
    },
    digitalProductPurchase: {
      findUnique: async () => ({
        id: "dpp-1",
        buyerId: "u-1",
        productId: "dp-1",
        amountPaise: 59000,
        status: mockPurchaseRow.status,
      }),
      findMany: async ({ where }: { where: { status: string } }) =>
        where.status === "FAILED" && mockPurchaseRow.status === "FAILED"
          ? [
              {
                id: "dpp-1",
                gatewayOrderId: "order_f",
                status: "FAILED",
                createdAt: new Date(Date.now() - 2 * 3600_000),
              },
            ]
          : [],
      updateMany: vi.fn(async ({ where }: { where: { status: string } }) => {
        if (where.status !== mockPurchaseRow.status) return { count: 0 };
        if (where.status === "PENDING") mockPurchaseRow.status = "FAILED";
        return { count: 1 };
      }),
    },
  },
}));
vi.mock("../../lib/cron/with-cron-lock", async () => ({
  withCronLock: (
    await vi.importActual<typeof import("../fixtures/lock-mocks.vt")>(
      "../fixtures/lock-mocks.vt",
    )
  ).runWithLease,
}));
vi.mock("../../lib/payments/core/razorpay", () => ({
  readRazorpayOrderHolding: (id: string) => mockHolding(id),
  fetchRazorpayOrder: async (id: string) => ({ id, notes: NOTES }),
}));
vi.mock("../../app/api/webhooks/razorpay-dispatch", () => ({
  routeCapturedPayment: async (input: {
    orderId: string;
    notes: Record<string, string>;
    amountPaise: number;
    gatewayPaymentId: string;
    method?: string;
  }) => {
    const { handleDigitalProductPurchaseSuccess } =
      await import("../../lib/payments/webhooks/digital-product-purchase");
    await handleDigitalProductPurchaseSuccess(
      input.orderId,
      input.gatewayPaymentId,
      input.notes,
      input.amountPaise,
      input.method,
    );
  },
}));
vi.mock("../../lib/payments/operations/booking-refund", () => ({
  refundBookingPayment: (...a: unknown[]) => mockRefund(...a),
}));
vi.mock("../../lib/payments/payouts/earnings-service", () => ({
  createEarningsFromPayment: (...a: unknown[]) => mockCreateEarnings(...a),
}));
vi.mock("../../lib/payments/billing/consumer-invoice", () => ({
  mintConsumerInvoiceBestEffort: (...a: unknown[]) => mockMintInvoice(...a),
}));
vi.mock("../../lib/digital-products/purchase-email", () => ({
  prepareDigitalProductReceipt: async (input: { purchaseId: string }) => ({
    purchaseId: input.purchaseId,
  }),
  stageDigitalProductReceipt: (...a: unknown[]) => mockStageReceipt(...a),
  flushDigitalProductReceipt: (...a: unknown[]) => mockFlushReceipt(...a),
  stageOwedDigitalProductReceipts: async () => ({
    checked: 0,
    handled: 0,
    failedIds: [],
  }),
}));
vi.mock("../../lib/observability/report", () => ({
  reportSentryError: vi.fn(),
}));
vi.mock("@sentry/nextjs", () => ({ captureMessage: vi.fn() }));

import {
  UnbookedProductSaleError,
  handleDigitalProductPurchaseFailure,
  handleDigitalProductPurchaseSuccess,
} from "../../lib/payments/webhooks/digital-product-purchase";
import { reconcileStandalonePurchases } from "../../scripts/payments/reconcile-standalone-purchases";
import { revokeStandaloneSaleEntitlement } from "../../lib/payments/digital-product-entitlement";
import type { Tx } from "../../lib/prisma";

const NOTES = vi.hoisted(() => ({
  type: "digital_product_purchase",
  productId: "dp-1",
  userId: "u-1",
  originalAmountPaise: "50000",
  taxAmountPaise: "9000",
}));

function purchase(
  status: string,
  gatewayPaymentId: string | null = null,
  attributionSource: string | null = null,
) {
  return {
    id: "dpp-1",
    productId: "dp-1",
    buyerId: "u-1",
    amountPaise: 59000,
    status,
    gatewayPaymentId,
    attributionSource,
    product: {
      id: "dp-1",
      expertProfileId: "cp-1" as string | null,
      organizationId: null as string | null,
      visibility: "PUBLIC",
      status: "PUBLISHED",
      takenDownAt: null,
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.ENABLE_HOST_ORGS = "true";
  mockPurchaseRow.status = "PENDING";
  mockPaymentLookup.mockResolvedValue(null);
  mockStageReceipt.mockResolvedValue([{ staged: { id: "fe_1" } }]);
  mockTx.payment.findUnique.mockResolvedValue(null);
  mockTx.digitalProductPurchase.findFirst.mockResolvedValue(null);
  mockTx.digitalProduct.findFirst.mockResolvedValue({
    id: "dp-1",
    expertProfileId: "cp-1",
    organizationId: null,
  });
  mockTx.digitalProduct.findUnique.mockResolvedValue({ pricePaise: 50000 });
  mockTx.organization.updateMany.mockResolvedValue({ count: 1 });
  mockTx.digitalProductPurchase.updateMany.mockResolvedValue({ count: 1 });
  mockTx.payment.create.mockImplementation(({ data }) =>
    Promise.resolve({ id: `pay-${data.paymentIntent}`, ...data }),
  );
  mockRefund.mockResolvedValue({ refundId: "rf-1" });
  mockTx.expertEarnings.findFirst.mockResolvedValue({ id: "earn-1" });
  mockTx.organizationEarnings.findFirst.mockResolvedValue(null);
  mockTx.ledgerTransaction.findUnique.mockResolvedValue({ id: "ltxn-1" });
});

it("settles a capture atomically and refunds mismatched and duplicate captures", async () => {
  mockTx.digitalProductPurchase.findUnique.mockResolvedValueOnce(
    purchase("PENDING"),
  );
  await handleDigitalProductPurchaseSuccess(
    "order_1",
    "pay_A",
    NOTES,
    59000,
    "netbanking",
  );
  expect(mockTx.digitalProductPurchase.updateMany).toHaveBeenNthCalledWith(1, {
    where: { id: "dpp-1", status: "PENDING" },
    data: { status: "SUCCEEDED", gatewayPaymentId: "pay_A" },
  });
  expect(mockTx.payment.create.mock.calls[0][0].data).toMatchObject({
    appointmentId: null,
    amountPaise: 59000,
    originalAmountPaise: 50000,
    taxAmountPaise: 9000,
    paymentIntent: "order_1",
    paymentStatus: "SUCCEEDED",
    paymentMethod: "NETBANKING",
    description: "Digital product sale: product dp-1",
    legs: { create: { source: "CARD", amountPaise: 59000 } },
  });
  expect(mockTx.digitalProductPurchase.updateMany).toHaveBeenNthCalledWith(2, {
    where: { id: "dpp-1", paymentId: null },
    data: { paymentId: "pay-order_1" },
  });
  expect(mockCreateEarnings).toHaveBeenCalledWith(
    expect.objectContaining({ appointmentType: "DIGITAL_PRODUCT", tx: mockTx }),
  );
  expect(mockMintInvoice).toHaveBeenCalledWith({ paymentId: "pay-order_1" });
  // The receipt is staged on the settling transaction itself.
  expect(mockStageReceipt).toHaveBeenCalledWith(mockTx, {
    purchaseId: "dpp-1",
  });
  expect(mockFlushReceipt).toHaveBeenCalled();
  expect(mockRefund).not.toHaveBeenCalled();

  // Amount mismatch: staged under the marker, refunded, never granted.
  vi.clearAllMocks();
  mockTx.digitalProductPurchase.findUnique.mockResolvedValueOnce(
    purchase("PENDING"),
  );
  await handleDigitalProductPurchaseSuccess("order_2", "pay_B", NOTES, 100);
  expect(mockTx.digitalProductPurchase.updateMany).not.toHaveBeenCalled();
  expect(mockTx.payment.create.mock.calls[0][0].data.description).toMatch(
    /^Auto-refund pending: capture amount 100p.*Digital product NOT granted\.$/,
  );
  expect(mockRefund).toHaveBeenCalledWith(
    expect.objectContaining({
      dedupeKey: "digital-product-capture:pay-order_2",
    }),
  );
  expect(mockSettleMarker.mock.calls[0][0].data.description).toMatch(
    /^Auto-refunded:/,
  );

  // A second payment on an order already settled by pay_A refunds pay_C only.
  vi.clearAllMocks();
  mockTx.digitalProductPurchase.findUnique.mockResolvedValueOnce(
    purchase("SUCCEEDED", "pay_A"),
  );
  await handleDigitalProductPurchaseSuccess("order_1", "pay_C", NOTES, 59000);
  expect(mockTx.payment.create.mock.calls[0][0].data).toMatchObject({
    paymentIntent: "pay_C",
  });
  expect(mockCreateEarnings).not.toHaveBeenCalled();
  expect(mockStageReceipt).not.toHaveBeenCalled();
});

it("refunds a late capture whose purchase was deleted with its product to the buyer the notes name", async () => {
  const buyer = "0190a000-0000-7000-8000-000000000001";
  mockTx.digitalProductPurchase.findUnique.mockResolvedValueOnce(null);
  mockTx.user.findUnique.mockResolvedValueOnce({
    id: buyer,
  });
  await handleDigitalProductPurchaseSuccess(
    "order_9",
    "pay_D",
    { ...NOTES, userId: buyer },
    59000,
  );
  expect(mockTx.payment.create.mock.calls[0][0].data).toMatchObject({
    userId: buyer,
    paymentIntent: "order_9",
    description: expect.stringMatching(/its purchase no longer exists/),
  });
  expect(mockTx.digitalProductPurchase.updateMany).not.toHaveBeenCalled();
  expect(mockCreateEarnings).not.toHaveBeenCalled();
  expect(mockStageReceipt).not.toHaveBeenCalled();
  expect(mockRefund).toHaveBeenCalledWith(
    expect.objectContaining({
      dedupeKey: "digital-product-capture:pay-order_9",
    }),
  );
});

it("settles under the product row lock and refunds when the last file was removed first", async () => {
  mockTx.digitalProductPurchase.findUnique.mockResolvedValueOnce(
    purchase("PENDING"),
  );
  mockTx.digitalProduct.findFirst.mockResolvedValueOnce(null);
  await handleDigitalProductPurchaseSuccess("order_1", "pay_A", NOTES, 59000);
  expect(mockTx.$executeRaw).toHaveBeenCalledTimes(1);
  // The purchase stays unsettled; the capture is staged under the marker and refunded.
  expect(mockTx.digitalProductPurchase.updateMany).not.toHaveBeenCalled();
  expect(mockTx.payment.create.mock.calls[0][0].data.description).toMatch(
    /^Auto-refund pending: NO_DELIVERABLE .*Digital product NOT granted\.$/,
  );
  expect(mockRefund).toHaveBeenCalledTimes(1);
  expect(mockCreateEarnings).not.toHaveBeenCalled();
  expect(mockStageReceipt).not.toHaveBeenCalled();

  // A deliverable product: the lock is taken before the purchase CAS.
  vi.clearAllMocks();
  mockTx.digitalProductPurchase.findUnique.mockResolvedValueOnce(
    purchase("PENDING"),
  );
  await handleDigitalProductPurchaseSuccess("order_1", "pay_A", NOTES, 59000);
  expect(mockTx.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(
    mockTx.digitalProductPurchase.updateMany.mock.invocationCallOrder[0],
  );
});

it("refunds a capture on a product with no owner and never grants it", async () => {
  const ownerless = purchase("PENDING");
  ownerless.product = { ...ownerless.product, expertProfileId: null };
  mockTx.digitalProductPurchase.findUnique.mockResolvedValueOnce(ownerless);
  await handleDigitalProductPurchaseSuccess("order_1", "pay_A", NOTES, 59000);
  expect(mockTx.digitalProductPurchase.updateMany).not.toHaveBeenCalled();
  expect(mockTx.payment.create.mock.calls[0][0].data.description).toMatch(
    /^Auto-refund pending: NO_OWNER .*Digital product NOT granted\.$/,
  );
  expect(mockCreateEarnings).not.toHaveBeenCalled();
  expect(mockStageReceipt).not.toHaveBeenCalled();
  expect(mockRefund).toHaveBeenCalledWith(
    expect.objectContaining({
      dedupeKey: "digital-product-capture:pay-order_1",
    }),
  );
});

function orgPurchase() {
  const row = purchase("PENDING");
  row.product = {
    ...row.product,
    expertProfileId: null,
    organizationId: "org_a",
  };
  mockTx.digitalProduct.findFirst.mockResolvedValue({
    id: "dp-1",
    expertProfileId: null,
    organizationId: "org_a",
  });
  return row;
}

it("settles an organisation's product to the organisation, with no consultant on the shim", async () => {
  mockTx.digitalProductPurchase.findUnique.mockResolvedValueOnce(orgPurchase());
  mockTx.expertEarnings.findFirst.mockResolvedValue(null);
  mockTx.organizationEarnings.findFirst.mockResolvedValue({ id: "org-earn-1" });
  await handleDigitalProductPurchaseSuccess("order_1", "pay_A", NOTES, 59000);

  expect(mockCreateEarnings).toHaveBeenCalledWith(
    expect.objectContaining({
      appointmentType: "DIGITAL_PRODUCT",
      tx: mockTx,
      payment: expect.objectContaining({
        appointment: {
          expertProfile: null,
          organizationId: "org_a",
          webinar: null,
          class: null,
        },
      }),
    }),
  );
  // A public product's Payment names no organisation: not a B2B sale.
  const created = mockTx.payment.create.mock.calls[0][0].data;
  expect(created.organizationId).toBeNull();
  expect(created).not.toHaveProperty("hostOrganizationId");
  expect(mockStageReceipt).toHaveBeenCalled();
  expect(mockMintInvoice).toHaveBeenCalledWith({ paymentId: "pay-order_1" });
  expect(mockRefund).not.toHaveBeenCalled();
});

it("refunds a capture when a deactivation committed first: the organisation swap matches no row", async () => {
  mockTx.digitalProductPurchase.findUnique.mockResolvedValueOnce(orgPurchase());
  // Reads under the product lock still see the organisation selling; only the swap sees the deactivation.
  mockTx.organization.updateMany.mockResolvedValueOnce({ count: 0 });
  await handleDigitalProductPurchaseSuccess("order_1", "pay_A", NOTES, 59000);

  expect(mockTx.organization.updateMany).toHaveBeenCalledWith({
    where: { id: "org_a", status: "ACTIVE", canHost: true },
    data: { canHost: true },
  });
  expect(mockTx.digitalProductPurchase.updateMany).not.toHaveBeenCalled();
  expect(mockTx.payment.create.mock.calls[0][0].data.description).toMatch(
    /^Auto-refund pending: NOT_SELLING .*Digital product NOT granted\.$/,
  );
  expect(mockCreateEarnings).not.toHaveBeenCalled();
  expect(mockStageReceipt).not.toHaveBeenCalled();
  expect(mockRefund).toHaveBeenCalledWith(
    expect.objectContaining({
      dedupeKey: "digital-product-capture:pay-order_1",
    }),
  );
});

it("settles an organisation's sale holding its row between the product lock and the purchase CAS", async () => {
  mockTx.digitalProductPurchase.findUnique.mockResolvedValueOnce(orgPurchase());
  mockTx.expertEarnings.findFirst.mockResolvedValue(null);
  mockTx.organizationEarnings.findFirst.mockResolvedValue({ id: "org-earn-1" });
  await handleDigitalProductPurchaseSuccess("order_1", "pay_A", NOTES, 59000);

  const lockAt = mockTx.$executeRaw.mock.invocationCallOrder[0];
  const swapAt = mockTx.organization.updateMany.mock.invocationCallOrder[0];
  const claimAt =
    mockTx.digitalProductPurchase.updateMany.mock.invocationCallOrder[0];
  expect(lockAt).toBeLessThan(swapAt);
  expect(swapAt).toBeLessThan(claimAt);
  expect(mockCreateEarnings).toHaveBeenCalledTimes(1);
  expect(mockRefund).not.toHaveBeenCalled();
});

it("settles a consultant's sale without writing any organisation row", async () => {
  mockTx.digitalProductPurchase.findUnique.mockResolvedValueOnce(
    purchase("PENDING"),
  );
  await handleDigitalProductPurchaseSuccess("order_1", "pay_A", NOTES, 59000);
  expect(mockTx.organization.updateMany).not.toHaveBeenCalled();
  expect(mockCreateEarnings).toHaveBeenCalledTimes(1);
});

it("reads the sale's earnings and journal one statement at a time on the transaction", async () => {
  mockTx.digitalProductPurchase.findUnique.mockResolvedValueOnce(orgPurchase());
  let issued = false;
  let answer: (row: null) => void = () => {};
  mockTx.expertEarnings.findFirst.mockImplementationOnce(() => {
    issued = true;
    return new Promise<null>((resolve) => (answer = resolve));
  });
  mockTx.organizationEarnings.findFirst.mockResolvedValue({ id: "org-earn-1" });

  const settling = handleDigitalProductPurchaseSuccess(
    "order_1",
    "pay_A",
    NOTES,
    59000,
  );
  for (let i = 0; i < 50 && !issued; i++) {
    await new Promise((r) => setTimeout(r, 0));
  }
  expect(issued).toBe(true);
  // The next read waits for the first to answer: one connection per transaction.
  expect(mockTx.organizationEarnings.findFirst).not.toHaveBeenCalled();
  expect(mockTx.ledgerTransaction.findUnique).not.toHaveBeenCalled();
  answer(null);
  await settling;
  expect(mockTx.organizationEarnings.findFirst).toHaveBeenCalledTimes(1);
  // An earnings row answers alone; the journal is not read.
  expect(mockTx.ledgerTransaction.findUnique).not.toHaveBeenCalled();
  expect(mockRefund).not.toHaveBeenCalled();
});

it("rolls the settle back when earnings creation wrote nothing", async () => {
  mockTx.digitalProductPurchase.findUnique.mockResolvedValueOnce(orgPurchase());
  mockCreateEarnings.mockResolvedValueOnce(null);
  mockTx.expertEarnings.findFirst.mockResolvedValue(null);
  mockTx.organizationEarnings.findFirst.mockResolvedValue(null);
  mockTx.ledgerTransaction.findUnique.mockResolvedValue(null);

  await expect(
    handleDigitalProductPurchaseSuccess("order_1", "pay_A", NOTES, 59000),
  ).rejects.toThrow(UnbookedProductSaleError);
  // The throw leaves the transaction callback, so nothing it wrote commits.
  expect(mockMintInvoice).not.toHaveBeenCalled();
  expect(mockFlushReceipt).not.toHaveBeenCalled();
  expect(mockRefund).not.toHaveBeenCalled();
});

it("commits a sale whose whole price is the platform fee on its booking journal alone", async () => {
  mockTx.digitalProductPurchase.findUnique.mockResolvedValueOnce(orgPurchase());
  mockTx.expertEarnings.findFirst.mockResolvedValue(null);
  mockTx.organizationEarnings.findFirst.mockResolvedValue(null);
  mockTx.ledgerTransaction.findUnique.mockResolvedValue({ id: "ltxn-1" });
  await expect(
    handleDigitalProductPurchaseSuccess("order_1", "pay_A", NOTES, 59000),
  ).resolves.toBeUndefined();
  expect(mockTx.ledgerTransaction.findUnique).toHaveBeenCalledWith({
    where: { idempotencyKey: "booking:pay-order_1" },
    select: { id: true },
  });
});

it("revokes the digital entitlement by its purchase link, and nothing for a payment no product sale names", async () => {
  const tx = mockTx as unknown as Tx;
  mockTx.digitalProductPurchase.findUnique.mockResolvedValueOnce({
    id: "dpp-1",
  });
  await revokeStandaloneSaleEntitlement(tx, {
    id: "pay-1",
    paymentIntent: "order_1",
  });
  expect(mockTx.digitalProductPurchase.updateMany).toHaveBeenCalledWith({
    where: { paymentId: "pay-1", status: "SUCCEEDED" },
    data: { status: "REFUNDED" },
  });

  mockTx.digitalProductPurchase.findUnique.mockResolvedValueOnce(null);
  await revokeStandaloneSaleEntitlement(tx, {
    id: "pay-2",
    paymentIntent: "order_2",
  });
  expect(mockTx.digitalProductPurchase.updateMany).toHaveBeenCalledTimes(1);
});

it("keeps the receipt obligation when the process dies after the settling commit", async () => {
  mockTx.digitalProductPurchase.findUnique.mockResolvedValueOnce(
    purchase("PENDING"),
  );
  mockMintInvoice.mockRejectedValueOnce(new Error("process killed"));
  await expect(
    handleDigitalProductPurchaseSuccess("order_1", "pay_A", NOTES, 59000),
  ).rejects.toThrow("process killed");
  // Staged before commit, so the email retry sweep owns delivery whatever the attempt did.
  expect(mockStageReceipt).toHaveBeenCalledWith(mockTx, {
    purchaseId: "dpp-1",
  });

  // The redelivered webhook short-circuits on the settled Payment and stages nothing new.
  mockPaymentLookup.mockResolvedValueOnce({
    id: "pay-order_1",
    paymentStatus: "SUCCEEDED",
    amountPaise: 59000,
    gatewayPaymentId: "pay_A",
  });
  await handleDigitalProductPurchaseSuccess("order_1", "pay_A", NOTES, 59000);
  expect(mockStageReceipt).toHaveBeenCalledTimes(1);
});

it("recovers a capture on a failed attempt's order when the webhook never arrives", async () => {
  // The first attempt fails on the order; the buyer's retry captures on the same order.
  await handleDigitalProductPurchaseFailure("order_f");
  expect(mockPurchaseRow.status).toBe("FAILED");
  mockHolding.mockResolvedValue({
    kind: "captured",
    paymentId: "pay_R",
    amountPaise: 59000,
    method: "upi",
  });
  mockTx.digitalProductPurchase.findUnique.mockResolvedValueOnce(
    purchase("FAILED"),
  );
  mockTx.digitalProductPurchase.updateMany.mockImplementation(
    async ({ data }: { data: { status?: string } }) => {
      if (data.status === "SUCCEEDED") mockPurchaseRow.status = "SUCCEEDED";
      return { count: 1 };
    },
  );

  const result = await reconcileStandalonePurchases({ limit: 5 });
  expect(result).toMatchObject({ scanned: 1, recovered: 1, errors: 0 });
  expect(mockTx.digitalProductPurchase.updateMany).toHaveBeenCalledWith({
    where: { id: "dpp-1", status: "FAILED" },
    data: { status: "SUCCEEDED", gatewayPaymentId: "pay_R" },
  });
  expect(mockTx.payment.create.mock.calls[0][0].data).toMatchObject({
    paymentIntent: "order_f",
    paymentStatus: "SUCCEEDED",
    paymentMethod: "UPI",
    amountPaise: 59000,
  });
  expect(mockRefund).not.toHaveBeenCalled();
});

describe("a capture on a superseded order", () => {
  const settledClaims = () =>
    mockTx.digitalProductPurchase.updateMany.mock.calls.filter(
      ([args]) => args.data?.status === "SUCCEEDED",
    );

  it.each([
    ["has since risen", 60000],
    ["has since dropped", 40000],
  ])(
    "refunds a failed order whose price %s, and never grants it",
    async (_label, pricePaise) => {
      mockTx.digitalProductPurchase.findUnique.mockResolvedValueOnce(
        purchase("FAILED"),
      );
      mockTx.digitalProduct.findUnique.mockResolvedValueOnce({ pricePaise });
      await handleDigitalProductPurchaseSuccess(
        "order_s",
        "pay_S",
        NOTES,
        59000,
        "card",
      );
      expect(mockTx.digitalProduct.findUnique).toHaveBeenCalledWith({
        where: { id: "dp-1" },
        select: { pricePaise: true },
      });
      expect(settledClaims()).toHaveLength(0);
      const created = mockTx.payment.create.mock.calls[0][0].data;
      expect(created).toMatchObject({
        paymentIntent: "order_s",
        paymentStatus: "SUCCEEDED",
      });
      expect(created.description).toMatch(
        /^Auto-refund pending: SUPERSEDED .*Digital product NOT granted\.$/,
      );
      expect(mockCreateEarnings).not.toHaveBeenCalled();
      expect(mockStageReceipt).not.toHaveBeenCalled();
      expect(mockRefund).toHaveBeenCalledTimes(1);
      expect(mockRefund).toHaveBeenCalledWith(
        expect.objectContaining({
          dedupeKey: "digital-product-capture:pay-order_s",
        }),
      );
    },
  );

  it("still grants a late retry on a failed order whose price has not changed", async () => {
    mockTx.digitalProductPurchase.findUnique.mockResolvedValueOnce(
      purchase("FAILED"),
    );
    await handleDigitalProductPurchaseSuccess("order_f", "pay_R", NOTES, 59000);
    expect(mockTx.digitalProductPurchase.updateMany).toHaveBeenCalledWith({
      where: { id: "dpp-1", status: "FAILED" },
      data: { status: "SUCCEEDED", gatewayPaymentId: "pay_R" },
    });
    expect(mockRefund).not.toHaveBeenCalled();
  });

  it("grants a PENDING order at its locked price even after the price changed", async () => {
    mockTx.digitalProductPurchase.findUnique.mockResolvedValueOnce(
      purchase("PENDING"),
    );
    mockTx.digitalProduct.findUnique.mockResolvedValue({ pricePaise: 60000 });
    await handleDigitalProductPurchaseSuccess("order_1", "pay_A", NOTES, 59000);
    expect(mockTx.digitalProduct.findUnique).not.toHaveBeenCalled();
    expect(settledClaims()).toHaveLength(1);
    expect(mockCreateEarnings).toHaveBeenCalledTimes(1);
    expect(mockRefund).not.toHaveBeenCalled();
  });
});

describe("the fee source on a settled sale", () => {
  const relationship = (source: string, firstPaymentId: string) => ({
    data: [
      {
        expertProfileId: "cp-1",
        buyerUserId: "u-1",
        source,
        firstPaymentId,
      },
    ],
    skipDuplicates: true,
  });

  it("stamps the purchase's source on the Payment it creates, with no referral, and records the relationship", async () => {
    mockTx.digitalProductPurchase.findUnique.mockResolvedValueOnce(
      purchase("PENDING", null, "OWN_LINK"),
    );
    await handleDigitalProductPurchaseSuccess("order_1", "pay_A", NOTES, 59000);
    const data = mockTx.payment.create.mock.calls[0][0].data;
    expect(data.attributionSource).toBe("OWN_LINK");
    expect(data).not.toHaveProperty("attributionReferralId");
    expect(mockCreateEarnings.mock.calls[0][0].payment.attributionSource).toBe(
      "OWN_LINK",
    );
    expect(mockTx.expertCustomerRelationship.createMany).toHaveBeenCalledWith(
      relationship("OWN_LINK", "pay-order_1"),
    );
  });

  it("stamps the order's existing Payment on the settle that claims it", async () => {
    mockTx.digitalProductPurchase.findUnique.mockResolvedValueOnce(
      purchase("PENDING", null, "MARKETPLACE"),
    );
    mockTx.payment.findUnique.mockResolvedValueOnce({
      id: "pay-pre",
      paymentStatus: "PENDING",
      description: null,
    });
    mockTx.paymentLeg.updateMany.mockResolvedValueOnce({ count: 1 });
    mockTx.payment.updateMany.mockResolvedValueOnce({ count: 1 });
    mockTx.payment.findUniqueOrThrow.mockResolvedValueOnce({
      id: "pay-pre",
      userId: "u-1",
      attributionSource: "MARKETPLACE",
    });
    await handleDigitalProductPurchaseSuccess("order_1", "pay_A", NOTES, 59000);
    expect(mockTx.payment.create).not.toHaveBeenCalled();
    expect(mockTx.payment.updateMany).toHaveBeenCalledWith({
      where: { id: "pay-pre", paymentStatus: "PENDING" },
      data: expect.objectContaining({
        paymentStatus: "SUCCEEDED",
        attributionSource: "MARKETPLACE",
      }),
    });
    expect(mockTx.expertCustomerRelationship.createMany).toHaveBeenCalledWith(
      relationship("MARKETPLACE", "pay-pre"),
    );
  });

  it("stamps nothing for a purchase with no stored source and records the relationship as MARKETPLACE", async () => {
    mockTx.digitalProductPurchase.findUnique.mockResolvedValueOnce(
      purchase("PENDING"),
    );
    await handleDigitalProductPurchaseSuccess("order_1", "pay_A", NOTES, 59000);
    expect(mockTx.payment.create.mock.calls[0][0].data).not.toHaveProperty(
      "attributionSource",
    );
    expect(mockTx.expertCustomerRelationship.createMany).toHaveBeenCalledWith(
      relationship("MARKETPLACE", "pay-order_1"),
    );
  });

  it("records no relationship for an organisation's product", async () => {
    mockTx.digitalProductPurchase.findUnique.mockResolvedValueOnce(
      orgPurchase(),
    );
    mockTx.expertEarnings.findFirst.mockResolvedValue(null);
    mockTx.organizationEarnings.findFirst.mockResolvedValue({
      id: "org-earn-1",
    });
    await handleDigitalProductPurchaseSuccess("order_1", "pay_A", NOTES, 59000);
    expect(mockTx.payment.create.mock.calls[0][0].data).not.toHaveProperty(
      "attributionSource",
    );
    expect(mockTx.expertCustomerRelationship.createMany).not.toHaveBeenCalled();
  });
});
