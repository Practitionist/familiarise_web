/**
 * @vitest-environment node
 */

/**
 * The buyer's verify door: a PENDING purchase whose order holds only failed
 * attempts moves to FAILED by CAS, an order still unattempted stays PENDING,
 * and a FAILED purchase stays recoverable by a later capture; a FAILED one
 * whose capture was refused and refunded answers REFUNDED.
 */
import { expect, it, vi } from "vitest";
const mockRow = vi.hoisted(() => ({ status: "PENDING" as string }));
const mockOrderPayment = vi.hoisted(() => ({
  description: null as string | null,
}));
const mockHolding = vi.hoisted(() => vi.fn());
const mockRoute = vi.hoisted(() => vi.fn());
const mockFetchOrder = vi.hoisted(() =>
  vi.fn(async function (id: string) {
    return {
      id,
      notes: { type: "digital_product_purchase" },
    };
  }),
);
const mockUpdateMany = vi.hoisted(() =>
  vi.fn(async ({ where }: { where: { status: string } }) => {
    if (where.status !== mockRow.status) return { count: 0 };
    mockRow.status = "FAILED";
    return { count: 1 };
  }),
);

vi.mock("../../lib/auth-helpers", () => ({
  requireApiAuth: async () => ({ session: { user: { id: "buyer_1" } } }),
}));
vi.mock("../../lib/rate-limit", () => ({
  applyRateLimit: async () => null,
  moneyOpsLimiter: {},
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    digitalProductPurchase: {
      findFirst: async () => ({
        status: mockRow.status,
        gatewayOrderId: "order_1",
        createdAt: new Date(),
      }),
      findUnique: async () => ({
        id: "dpp_1",
        status: mockRow.status,
        gatewayOrderId: "order_1",
      }),
      updateMany: (args: { where: { status: string } }) => mockUpdateMany(args),
    },
    payment: { findUnique: async () => mockOrderPayment },
  },
}));
vi.mock("../../lib/payments/core/razorpay", () => ({
  readRazorpayOrderHolding: (id: string) => mockHolding(id),
  fetchRazorpayOrder: (id: string) => mockFetchOrder(id),
}));
vi.mock("../../app/api/webhooks/razorpay-dispatch", () => ({
  routeCapturedPayment: (...a: unknown[]) => mockRoute(...a),
}));
vi.mock("../../lib/cron/with-cron-lock", () => ({ withCronLock: vi.fn() }));
vi.mock("../../lib/digital-products/purchase-email", () => ({}));
vi.mock("../../lib/payments/payouts/earnings-service", () => ({}));
vi.mock("../../lib/payments/billing/consumer-invoice", () => ({}));
vi.mock("../../lib/payments/operations/booking-refund", () => ({}));
vi.mock("../../lib/payments/ledger/unapplied-receipts", () => ({}));
vi.mock("../../lib/observability/report", () => ({
  reportSentryError: vi.fn(),
}));

import { POST as verify } from "../../app/api/digital-products/purchases/[purchaseId]/verify/route";

const call = async () => {
  const res = await verify(new Request("http://localhost/x"), {
    params: Promise.resolve({ purchaseId: "dpp_1" }),
  });
  return (await res.json()) as { data: { status: string } };
};

it("fails a PENDING order whose every attempt failed and keeps FAILED recoverable", async () => {
  mockHolding.mockResolvedValue({ kind: "empty", onlyFailed: false });
  await expect(call()).resolves.toMatchObject({ data: { status: "PENDING" } });
  expect(mockUpdateMany).not.toHaveBeenCalled();

  mockHolding.mockResolvedValue({ kind: "empty", onlyFailed: true });
  await expect(call()).resolves.toMatchObject({ data: { status: "FAILED" } });
  expect(mockUpdateMany).toHaveBeenCalledWith({
    where: { gatewayOrderId: "order_1", status: "PENDING" },
    data: { status: "FAILED" },
  });

  // A retry captured on the same order still routes from FAILED.
  mockHolding.mockResolvedValue({
    kind: "captured",
    paymentId: "pay_R",
    amountPaise: 59_000,
  });
  await call();
  expect(mockRoute).toHaveBeenCalledWith(
    expect.objectContaining({ orderId: "order_1", gatewayPaymentId: "pay_R" }),
  );
  expect(mockUpdateMany).toHaveBeenCalledTimes(1);
});

it("reads the order's notes alongside its payments, not after them", async () => {
  mockRow.status = "PENDING";
  let release: (value: unknown) => void = () => undefined;
  mockHolding.mockReturnValue(new Promise((resolve) => (release = resolve)));
  const pending = call();
  await new Promise((resolve) => setImmediate(resolve));
  // The payments read has not answered, yet the order read is already out.
  expect(mockFetchOrder).toHaveBeenCalledWith("order_1");
  release({ kind: "captured", paymentId: "pay_P", amountPaise: 59_000 });
  await pending;
  expect(mockRoute).toHaveBeenCalledWith(
    expect.objectContaining({ gatewayPaymentId: "pay_P" }),
  );
});

it("answers REFUNDED for a failed order whose capture was refused and refunded", async () => {
  mockRow.status = "FAILED";
  mockHolding.mockResolvedValue({ kind: "empty", onlyFailed: true });
  mockOrderPayment.description =
    "Auto-refunded: SUPERSEDED capture. Digital product NOT granted.";
  const body = await call();
  expect(body.data).toEqual({ id: "dpp_1", status: "REFUNDED" });
  mockOrderPayment.description = null;
});
