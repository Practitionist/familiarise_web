/**
 * Leaving a class refunds in full a make-up that replaces a session lost to a platform problem, however close it is,
 * until it is held, on real Postgres. A ₹8,000 seat, eight ₹1,000 sessions, two held, session 3 void and its make-up
 * placed; the other five are more than a day out.
 */
import { expect, it } from "vitest";
import "./harness-seat-leave-route.vt";
import prisma from "../../../lib/prisma";
import { HOUR_MS } from "./harness";
import {
  EIGHT_SESSIONS_TWO_HELD,
  paidClassSeat,
} from "./harness-release-doors.vt";
import { refundedPaise, refundOnRowsEachTest } from "./harness-refunds.vt";
import { shownSeatTerms } from "./harness-seat-leave";
import { leaveSeat } from "./harness-seat-leave-route.vt";

refundOnRowsEachTest();

/** Session 3 is void for `outcome` and its make-up starts `hoursAhead` from now (held already when negative). */
async function withMakeUp(
  outcome: "PLATFORM_OUTAGE" | "HOST_ABSENT",
  hoursAhead: number,
) {
  const { host, cls, seat } = await paidClassSeat(EIGHT_SESSIONS_TWO_HELD);
  const lost = new Date(Date.now() - 5 * 24 * HOUR_MS);
  await prisma.appointmentOccurrence.update({
    where: { id: cls.occurrenceIds[2] },
    data: {
      startsAt: lost,
      endsAt: new Date(lost.getTime() + HOUR_MS),
      completionStatus: "VOIDED",
      outcome,
      voidedAt: lost,
      outcomeConfirmedAt: outcome === "HOST_ABSENT" ? lost : null,
      seatsSettledAt: lost,
    },
  });
  const startsAt = new Date(Date.now() + hoursAhead * HOUR_MS);
  await prisma.appointmentOccurrence.create({
    data: {
      appointmentId: cls.appointmentId,
      ordinal: 3,
      startsAt,
      endsAt: new Date(startsAt.getTime() + HOUR_MS),
      isTentative: false,
      expertProfileId: host.expertProfileId,
      completionStatus: hoursAhead < 0 ? "COMPLETED" : "SCHEDULED",
    },
  });
  return {
    paymentId: seat.paymentId,
    ref: { kind: "class" as const, eventId: cls.classId, userId: seat.userId },
  };
}

it.each([
  ["an outage's make-up three hours away", "PLATFORM_OUTAGE", 3, 600_000],
  ["an outage's make-up one hour away", "PLATFORM_OUTAGE", 1, 600_000],
  ["an outage's make-up already held", "PLATFORM_OUTAGE", -48, 500_000],
  ["an absent host's make-up three hours away", "HOST_ABSENT", 3, 550_000],
] as const)(
  "%s: the dialog and the leave agree on what comes back",
  async (_case, outcome, hoursAhead, expected) => {
    const { paymentId, ref } = await withMakeUp(outcome, hoursAhead);

    const shown = await shownSeatTerms(ref);
    expect(shown.expectedRefundPaise).toBe(expected);
    expect((await leaveSeat(ref, shown)).status).toBe(200);

    expect(await refundedPaise(paymentId)).toBe(expected);
  },
);
