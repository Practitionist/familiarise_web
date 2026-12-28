/**
 * @vitest-environment node
 */

/**
 * `/recover` is an ADMIN, step-up, reasoned door that refunds a booking payment with no booking linked. It never
 * books. The refund itself is proved on Postgres in `payment-without-booking.db.test.ts`.
 */

import type { BackofficeSurface } from "../../lib/auth/backoffice-permissions";
import { beforeEach, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";
import type { PlatformRole } from "@prisma/client";

vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));

let mockRole = vi.hoisted(() => "ADMIN" as PlatformRole);
let mockSessionCreatedAt = vi.hoisted(() => new Date());
vi.mock("../../lib/auth-helpers", () => ({
  requireBackofficeSurface: vi.fn(async (surface: BackofficeSurface) => {
    const { hasBackofficePermission } = await vi.importActual<
      typeof import("../../lib/auth/backoffice-permissions")
    >("../../lib/auth/backoffice-permissions");
    if (!hasBackofficePermission(mockRole, surface)) {
      return { error: NextResponse.json({}, { status: 403 }) };
    }
    return {
      session: {
        user: { id: "admin_1", role: mockRole },
        session: { createdAt: mockSessionCreatedAt },
      },
    };
  }),
}));

const opsLogCreate = vi.hoisted(() =>
  vi.fn(async function (_a: unknown) {
    return { id: "row" };
  }),
);
const paymentFindUnique = vi.hoisted(() => vi.fn());
const paymentCount = vi.hoisted(() => vi.fn());
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    payment: {
      findUnique: (a: unknown) => paymentFindUnique(a),
      count: (a: unknown) => paymentCount(a),
    },
    digitalProductPurchase: { findUnique: async () => null },
    opsActionLog: { create: (a: unknown) => opsLogCreate(a) },
  },
}));
vi.mock("../../lib/backoffice/money-limit", () => ({
  assertMoneyOpsBudget: vi.fn(async () => undefined),
}));
const refundBookingPayment = vi.hoisted(() => vi.fn());
vi.mock("../../lib/payments/operations/booking-refund", () => ({
  refundBookingPayment: (a: unknown) => refundBookingPayment(a),
}));

import { POST } from "@/app/api/payments/[paymentId]/recover/route";

const recover = (confirm?: string) =>
  POST(
    new NextRequest("https://x.test/api/payments/pay_1/recover", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reason: "paid with no booking", confirm }),
    }),
    { params: Promise.resolve({ paymentId: "pay_1" }) },
  );

const PAYMENT = {
  id: "pay_1",
  paymentIntent: "order_abc",
  paymentStatus: "SUCCEEDED",
  amountPaise: 180_000,
  appointmentId: null as string | null,
  parentPaymentId: null as string | null,
};

beforeEach(() => {
  vi.clearAllMocks();
  mockRole = "ADMIN";
  mockSessionCreatedAt = new Date();
  paymentCount.mockResolvedValue(1);
  paymentFindUnique.mockResolvedValue(PAYMENT);
  refundBookingPayment.mockResolvedValue({
    refundId: "rf_1",
    amountRefundedPaise: 180_000,
    rail: "GATEWAY",
    status: "SUCCEEDED",
  });
});

it("refuses STAFF, and an ADMIN session that has not re-authenticated", async () => {
  mockRole = "STAFF";
  expect((await recover()).status).toBe(403);
  mockRole = "ADMIN";
  mockSessionCreatedAt = new Date(Date.now() - 60 * 60 * 1000);
  expect((await (await recover()).json()).code).toBe("REAUTH_REQUIRED");
  expect(refundBookingPayment).not.toHaveBeenCalled();
});

it.each([
  ["PAYMENT_NOT_SUCCEEDED", { paymentStatus: "PENDING" }, 1],
  ["PAYMENT_HAS_BOOKING", { appointmentId: "appt_1" }, 1],
  ["NOT_A_BOOKING_PAYMENT", { parentPaymentId: "pay_0" }, 1],
  ["PAYMENT_RETURNED", {}, 0],
])("answers %s and sends nothing", async (code, change, unreturned) => {
  paymentFindUnique.mockResolvedValue({ ...PAYMENT, ...change });
  paymentCount.mockResolvedValue(unreturned);

  expect((await (await recover()).json()).code).toBe(code);
  expect(refundBookingPayment).not.toHaveBeenCalled();
});

it("asks for the word REFUND from ₹10,000, as the refund door does", async () => {
  paymentFindUnique.mockResolvedValue({ ...PAYMENT, amountPaise: 1_000_000 });

  expect((await (await recover()).json()).code).toBe("CONFIRM_WORD_REQUIRED");
  expect(refundBookingPayment).not.toHaveBeenCalled();
  expect((await recover("REFUND")).status).toBe(200);
});

it("refunds the whole payment under its own key and writes an OpsActionLog row", async () => {
  const res = await recover();

  expect(res.status).toBe(200);
  expect((await res.json()).message).toBe(
    "Refunded in full. The payment had no booking.",
  );
  expect(refundBookingPayment).toHaveBeenCalledWith({
    paymentId: "pay_1",
    reason: "no booking linked: paid with no booking",
    initiatedByUserId: "admin_1",
    dedupeKey: "recover-refund:pay_1",
  });
  expect(opsLogCreate).toHaveBeenCalledWith({
    data: expect.objectContaining({
      surface: "payments.manage",
      action: "payment.recover",
      targetKind: "Payment",
      targetId: "pay_1",
      reason: "paid with no booking",
    }),
    select: { id: true },
  });
});
