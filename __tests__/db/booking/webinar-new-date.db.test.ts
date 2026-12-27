/**
 * A webinar its host confirmedly missed, on the database: one new date replaces
 * the missed session, buyers may leave with a full refund, and the settlement
 * job refunds who is left. Each payment is refunded once.
 */
import { expect, it, vi } from "vitest";
import prisma from "../../../lib/prisma";
import { retimeWebinar } from "../../../lib/booking/event-retime";
import { readCancelWindowState } from "../../../lib/booking/cancellation-scope";
import { UNDELIVERED_OCCURRENCE } from "../../../scripts/earnings/release-earnings";
import { settleCancelledSessionForOne } from "../../../scripts/appointments/settle-cancelled-sessions";
import { futureAt } from "./harness";
import { refundedPaise, refundOnRowsEachTest } from "./harness-refunds";
import { leaveAsShown } from "./harness-seat-leave";
import { seedWebinar } from "./harness-seats";
import { daysAgo, paidSeat } from "./harness-sold-seats";

vi.mock("../../../lib/novu", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module")>(
      "../../fixtures/noop-module",
    )
  ).noopModule(),
);
vi.mock("../../../lib/novu/stage-then-attempt", () => ({
  __esModule: true,
  flushNotificationsAfter: vi.fn(async () => undefined),
}));

refundOnRowsEachTest();

const PRICE = 50_000;

const missed = (id: string, confirmedDaysAgo: number) =>
  prisma.appointmentOccurrence.update({
    where: { id },
    data: {
      startsAt: daysAgo(6),
      endsAt: new Date(daysAgo(6).getTime() + 3_600_000),
      completionStatus: "VOIDED",
      outcome: "HOST_ABSENT",
      outcomeAt: daysAgo(5.9),
      voidedAt: daysAgo(5.9),
      outcomeConfirmedAt: daysAgo(confirmedDaysAgo),
    },
  });

async function missedWebinar(confirmedDaysAgo: number) {
  const webinar = await seedWebinar({
    capacity: 5,
    startsAt: daysAgo(6),
    price: PRICE,
  });
  const session = await prisma.appointmentOccurrence.findFirstOrThrow({
    where: { appointmentId: webinar.appointmentId },
    select: { id: true },
  });
  await missed(session.id, confirmedDaysAgo);
  const buy = async (joinedDaysAgo: number) => {
    const { userId, paymentId } = await paidSeat(
      webinar,
      PRICE,
      [],
      joinedDaysAgo,
    );
    const seat = {
      kind: "webinar" as const,
      eventId: webinar.webinarId,
      userId,
    };
    return { paymentId, leave: () => leaveAsShown(seat) };
  };
  return { webinar, sessionId: session.id, buy };
}

it("refunds who leaves at once and everyone else when 3 days pass, each payment once", async () => {
  const { sessionId, buy } = await missedWebinar(2.9);
  const goes = await buy(10);
  const waits = await buy(9);
  await goes.leave();
  expect(await refundedPaise(goes.paymentId)).toBe(PRICE);
  expect((await settleCancelledSessionForOne(sessionId)).scanned).toBe(0);

  await missed(sessionId, 3.1);
  expect((await settleCancelledSessionForOne(sessionId)).scanned).toBe(1);
  expect((await settleCancelledSessionForOne(sessionId)).scanned).toBe(0);
  expect(await refundedPaise(goes.paymentId)).toBe(PRICE);
  expect(await refundedPaise(waits.paymentId)).toBe(PRICE);
});

it("replaces the session, frees the old buyers until it starts, and refunds everyone at once when it is missed too", async () => {
  const { webinar, sessionId, buy } = await missedWebinar(1);
  const goes = await buy(10);
  const waits = await buy(9);
  const { occurrenceId } = await retimeWebinar({
    appointmentId: webinar.appointmentId,
    startsAt: futureAt(9, 14),
    actorUserId: webinar.host.userId,
  });
  expect(
    await prisma.appointmentOccurrence.findUniqueOrThrow({
      where: { id: sessionId },
      select: { completionStatus: true, outcome: true },
    }),
  ).toEqual({ completionStatus: "CANCELLED", outcome: "HOST_ABSENT" });
  await goes.leave();
  expect(await refundedPaise(goes.paymentId)).toBe(PRICE);

  await missed(occurrenceId, 0.01);
  expect((await settleCancelledSessionForOne(occurrenceId)).scanned).toBe(1);
  expect(await refundedPaise(goes.paymentId)).toBe(PRICE);
  expect(await refundedPaise(waits.paymentId)).toBe(PRICE);
});

it("reads as delivered once the new date is held, so the expert is paid and it can't be cancelled", async () => {
  const { webinar } = await missedWebinar(1);
  const { occurrenceId } = await retimeWebinar({
    appointmentId: webinar.appointmentId,
    startsAt: futureAt(9, 14),
    actorUserId: webinar.host.userId,
  });
  await prisma.appointmentOccurrence.update({
    where: { id: occurrenceId },
    data: {
      startsAt: daysAgo(1),
      endsAt: new Date(daysAgo(1).getTime() + 3_600_000),
      completionStatus: "COMPLETED",
      outcome: "HELD",
    },
  });
  expect(
    await prisma.appointmentOccurrence.count({
      where: {
        appointmentId: webinar.appointmentId,
        ...UNDELIVERED_OCCURRENCE,
      },
    }),
  ).toBe(0);
  expect(
    await readCancelWindowState(prisma, {
      appointmentId: webinar.appointmentId,
      classId: null,
    }),
  ).toBe("DELIVERED");
});
