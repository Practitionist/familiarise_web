/**
 * @vitest-environment node
 */

/**
 * `/recover` is an ADMIN, step-up, reasoned door, and it only books the plan,
 * event and appointment type the buyer's Razorpay order was minted for.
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
    opsActionLog: { create: (a: unknown) => opsLogCreate(a) },
  },
}));

const fetchRazorpayOrder = vi.hoisted(() => vi.fn());
vi.mock("../../lib/payments/core/razorpay", () => ({
  fetchRazorpayOrder: (...a: unknown[]) => fetchRazorpayOrder(...a),
}));
const handlePaymentSuccess = vi.hoisted(() =>
  vi.fn(async (..._a: unknown[]) => "confirmed"),
);
vi.mock("../../lib/payments/webhooks/handlers", () => ({
  handlePaymentSuccess: (...a: unknown[]) => handlePaymentSuccess(...a),
  RecoveryAlreadyDoneError: class extends Error {},
  RecoveryRefusedError: class extends Error {},
}));

import { POST } from "@/app/api/payments/[paymentId]/recover/route";
import { CaptureLockBusyError } from "@/lib/payments/webhooks/capture-lock";
import { CaptureTimeUnknownError } from "@/lib/payments/webhooks/capture-time";

const PLAN = "0193b2c4-33c2-755a-8353-9e9c37389503";
const OTHER_PLAN = "0193b2c4-e35f-7eb1-8293-7b1d0703350f";
const CHECKOUT_NOTES = {
  appointmentId: "pending",
  appointmentType: "CONSULTATION",
  userId: "0193b2c4-58c6-7457-869c-c710fcd2eed6",
  planId: PLAN,
  startsAt: "2026-06-12T10:00:00.000Z",
  endsAt: "2026-06-12T10:30:00.000Z",
};

const recover = (metadata: Record<string, string>) =>
  POST(
    new NextRequest("https://x.test/api/payments/pay_1/recover", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ metadata, reason: "notes failed validation" }),
    }),
    { params: Promise.resolve({ paymentId: "pay_1" }) },
  );

beforeEach(() => {
  vi.clearAllMocks();
  mockRole = "ADMIN";
  mockSessionCreatedAt = new Date();
  paymentCount.mockResolvedValue(1);
  paymentFindUnique.mockResolvedValue({
    id: "pay_1",
    paymentIntent: "order_abc",
    paymentGateway: "RAZORPAY",
    paymentStatus: "SUCCEEDED",
    appointmentId: null,
  });
  fetchRazorpayOrder.mockResolvedValue({
    id: "order_abc",
    amount: 50_000,
    currency: "INR",
    status: "paid",
    notes: CHECKOUT_NOTES,
  });
});

it("refuses STAFF", async () => {
  mockRole = "STAFF";
  expect((await recover(CHECKOUT_NOTES)).status).toBe(403);
  expect(handlePaymentSuccess).not.toHaveBeenCalled();
});

it("refuses an ADMIN session that has not re-authenticated", async () => {
  mockSessionCreatedAt = new Date(Date.now() - 60 * 60 * 1000);
  const res = await recover(CHECKOUT_NOTES);
  expect(res.status).toBe(403);
  expect((await res.json()).code).toBe("REAUTH_REQUIRED");
  expect(handlePaymentSuccess).not.toHaveBeenCalled();
});

it("refuses a plan the buyer did not pay for, before any earnings are written", async () => {
  const res = await recover({ ...CHECKOUT_NOTES, planId: OTHER_PLAN });
  expect(res.status).toBe(409);
  expect((await res.json()).code).toBe("RECOVER_TARGET_MISMATCH");
  expect(handlePaymentSuccess).not.toHaveBeenCalled();
});

it("refuses a capture that was refunded, marked for refund or disputed", async () => {
  paymentCount.mockResolvedValue(0);
  const res = await recover(CHECKOUT_NOTES);
  expect(res.status).toBe(409);
  expect((await res.json()).code).toBe("PAYMENT_RETURNED");
  expect(handlePaymentSuccess).not.toHaveBeenCalled();
});

it("recovers the paid-for booking and writes an OpsActionLog row", async () => {
  paymentFindUnique
    .mockResolvedValueOnce({
      id: "pay_1",
      paymentIntent: "order_abc",
      paymentGateway: "RAZORPAY",
      paymentStatus: "SUCCEEDED",
      appointmentId: null,
    })
    .mockResolvedValueOnce({
      id: "pay_1",
      appointmentId: "appt_1",
      paymentStatus: "SUCCEEDED",
      appointment: { id: "appt_1" },
    });
  const res = await recover(CHECKOUT_NOTES);
  expect(res.status).toBe(200);
  expect(handlePaymentSuccess).toHaveBeenCalledWith(
    "order_abc",
    CHECKOUT_NOTES,
    undefined,
    undefined,
    {
      recover: true,
      captureTime: { kind: "payment_started", decidesLate: true },
    },
  );
  expect(opsLogCreate).toHaveBeenCalledWith(
    expect.objectContaining({
      data: expect.objectContaining({
        surface: "payments.manage",
        action: "payment.recover",
        targetKind: "Payment",
        targetId: "pay_1",
        reason: "notes failed validation",
      }),
    }),
  );
});

it.each([
  [
    "another door holds the order's capture lock",
    new CaptureLockBusyError("order_abc"),
  ],
  [
    "the capture time that decides the seat is unproven",
    new CaptureTimeUnknownError("order_abc"),
  ],
])("answers 409 CAPTURE_IN_PROGRESS while %s", async (_label, error) => {
  handlePaymentSuccess.mockRejectedValueOnce(error);
  const res = await recover(CHECKOUT_NOTES);
  expect(res.status).toBe(409);
  expect((await res.json()).code).toBe("CAPTURE_IN_PROGRESS");
});

it("does not answer CAPTURE_IN_PROGRESS for a lock timeout from a later statement", async () => {
  handlePaymentSuccess.mockRejectedValueOnce(
    Object.assign(new Error("canceling statement due to lock timeout"), {
      name: "DriverAdapterError",
      cause: { kind: "postgres", code: "55P03", originalCode: "55P03" },
    }),
  );
  const res = await recover(CHECKOUT_NOTES);
  expect(res.status).toBe(500);
});
