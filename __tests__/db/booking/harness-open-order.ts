/** Reads and pays a buyer's open order after another of their checkouts was refused. */
import { expect } from "vitest";
import prisma from "../../../lib/prisma";

/** The order is still PENDING on its held booking, and its capture confirms that booking. */
export async function expectOpenOrderPayable(open: {
  appointmentId: string;
  userId: string;
  orderId: string;
  metadata: {
    appointmentType: "CLASS" | "WEBINAR" | "MENTORSHIP";
    planId: string;
    eventId?: string;
  };
}) {
  // Lazy: a suite's own mocks must be in place before the capture graph loads.
  const { handlePaymentSuccess } =
    await import("../../../lib/payments/webhooks/handlers");
  const read = async () => {
    const order = await prisma.payment.findUniqueOrThrow({
      where: { paymentIntent: open.orderId },
      select: { paymentStatus: true, description: true, amountPaise: true },
    });
    const seat = await prisma.appointmentParticipant.findFirstOrThrow({
      where: {
        appointmentId: open.appointmentId,
        userId: open.userId,
        role: "LEARNER",
      },
      select: { status: true },
    });
    return { order, seat };
  };

  const held = await read();
  expect(held.order.paymentStatus).toBe("PENDING");
  expect(held.seat.status).toBe("HELD");

  await handlePaymentSuccess(
    open.orderId,
    { appointmentId: "pending", userId: open.userId, ...open.metadata },
    Number(held.order.amountPaise),
    undefined,
    { captureTime: { kind: "signed_event", at: new Date() } },
  );

  const paid = await read();
  expect(paid.order.paymentStatus).toBe("SUCCEEDED");
  expect(paid.order.description ?? "").not.toMatch(/^Auto-refund/);
  expect(paid.seat.status).toBe("CONFIRMED");
}
