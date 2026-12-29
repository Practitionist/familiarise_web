/**
 * A payment that fails for good after its hold ended frees what it held, and
 * the learners waiting for it hear in the same transaction: the payer's seat on
 * a full webinar, or the time of a one-to-one booking.
 */
import { expect, it } from "vitest";
import prisma from "../../../lib/prisma";
import { handlePaymentFailure } from "../../../lib/payments/webhooks/handlers";
import {
  HOUR_MS,
  futureAt,
  seedHost,
  seedLearner,
  seedOneToOne,
} from "./harness";
import { seedHeldSeat, seedWebinar } from "./harness-seats";
import { seedWaiter } from "./harness-waiters";

const LAPSED = new Date(Date.now() - HOUR_MS);

it("releases the payer's seat only, and stores the waiter's bell and email", async () => {
  const webinar = await seedWebinar({ capacity: 2 });
  const failed = await seedHeldSeat(webinar, {
    status: "PENDING",
    expiresAt: LAPSED,
  });
  const other = await seedHeldSeat(webinar, {
    status: "SUCCEEDED",
    expiresAt: null,
  });
  const waiter = await seedLearner();
  await prisma.appointmentWaitlist.create({
    data: {
      appointmentId: webinar.appointmentId,
      userId: waiter.userId,
      planKind: "WEBINAR",
      planId: webinar.planId,
    },
  });

  await handlePaymentFailure(failed.payment.paymentIntent, "Card declined");

  const seatOf = async (userId: string) =>
    (
      await prisma.appointmentParticipant.findFirstOrThrow({
        where: { appointmentId: webinar.appointmentId, userId },
      })
    ).status;
  expect(await seatOf(failed.buyer.userId)).toBe("CANCELLED");
  expect(await seatOf(other.buyer.userId)).toBe("CONFIRMED");
  const row = await prisma.appointmentWaitlist.findFirstOrThrow({
    where: { userId: waiter.userId },
  });
  expect(row.status).toBe("NOTIFIED");
  expect(
    await prisma.emailOutbox.count({
      where: {
        emailType: "EVENT_SEAT_OPENED",
        entityRef: `appointment:${webinar.appointmentId}`,
      },
    }),
  ).toBe(1);
});

it("tells the learner waiting on a one-to-one time", async () => {
  const host = await seedHost();
  const startsAt = futureAt(5, 9);
  const window = { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) };
  const { payment } = await seedOneToOne(
    "consultation",
    host,
    await seedLearner(),
    window,
    {
      status: "PENDING",
      isTentative: true,
      payment: { status: "PENDING", expiresAt: LAPSED },
    },
  );
  const waiting = await seedWaiter(host.expertProfileId, window);
  await handlePaymentFailure(payment?.paymentIntent ?? "", "Card declined");
  expect(await waiting()).toBe("NOTIFIED");
});
