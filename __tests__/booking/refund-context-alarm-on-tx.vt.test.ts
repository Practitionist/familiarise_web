/**
 * @vitest-environment node
 */

/**
 * The multiple-refundable-payments alarm in resolveBookingRefundContext is
 * written on the caller's client and awaited, so inside a cancel transaction it
 * neither queues behind the transaction on a one-connection pool nor outlives
 * the commit.
 */

import { expect, it, vi } from "vitest";
const mockAlarm = vi.hoisted(() =>
  vi.fn(async (..._a: unknown[]) => undefined),
);
vi.mock("../../lib/enterprise/system-events", () => ({
  recordSystemErrorSafe: (...a: unknown[]) => mockAlarm(...a),
}));
vi.mock("../../lib/prisma", () => ({ __esModule: true, default: {} }));

import { resolveBookingRefundContext } from "@/lib/booking/cancellation-scope";

it("records the alarm with the transaction client it was handed", async () => {
  const payment = (id: string) => ({
    id,
    amountPaise: 50_000,
    paymentIntent: `order_${id}`,
    refunds: [],
    disputes: [],
  });
  const tx = {
    appointment: {
      findFirst: vi.fn(async function () {
        return {
          id: "appt-1",
          cancellationPolicy: null,
          payments: [payment("pay-1"), payment("pay-2")],
          mentorship: null,
          occurrences: [],
        };
      }),
    },
    refund: { findMany: vi.fn(async () => []) },
    appointmentOccurrence: { findMany: vi.fn(async () => []) },
    rescheduleRequest: { findMany: vi.fn(async () => []) },
  };

  const ctx = await resolveBookingRefundContext(
    { consultationId: "c-1" },
    undefined,
    tx as never,
  );

  expect(ctx.paidPayment?.id).toBe("pay-1");
  expect(mockAlarm).toHaveBeenCalledTimes(1);
  expect(mockAlarm).toHaveBeenCalledWith(
    expect.objectContaining({
      db: tx,
      context: expect.objectContaining({ paymentIds: ["pay-1", "pay-2"] }),
    }),
  );
});
