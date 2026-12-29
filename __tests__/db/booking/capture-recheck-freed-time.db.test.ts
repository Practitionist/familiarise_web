/**
 * The capture's confirm-time recheck uses every reader's row predicate: a
 * returned (CANCELLED) or host-cancelled row has freed its time, so a buyer
 * who paid for that time is confirmed, not refunded. A live confirmed row
 * still blocks.
 */
import { describe, expect, it } from "vitest";
import { Prisma } from "@prisma/client";
import prisma from "../../../lib/prisma";
import { confirmExistingAppointment } from "../../../lib/payments/webhooks/handlers";
import {
  futureAt,
  HOUR_MS,
  overlappingOccupyingPairs,
  seedLearner,
  seedHost,
  seedOneToOne,
  seedPaidMentorship,
} from "./harness";

async function capture(appointmentId: string, payerUserId: string) {
  return prisma.$transaction(
    (tx) => confirmExistingAppointment(tx, appointmentId, payerUserId),
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
  );
}

async function seedPaidHold(
  host: Awaited<ReturnType<typeof seedHost>>,
  startsAt: Date,
) {
  const buyer = await seedLearner();
  const hold = await seedOneToOne(
    "consultation",
    host,
    buyer,
    { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
    {
      status: "PENDING",
      bookingSource: "DIRECT_CHECKOUT",
      isTentative: true,
      payment: { status: "PENDING" },
    },
  );
  return { buyer, hold };
}

describe("capture recheck × freed host time", () => {
  it("confirms a capture into a session the previous client returned", async () => {
    const host = await seedHost();
    const startsAt = futureAt(5, 10);
    await seedOneToOne(
      "mentorship",
      host,
      await seedLearner(),
      { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
      { status: "APPROVED", isTentative: false, completionStatus: "CANCELLED" },
    );
    const { buyer, hold } = await seedPaidHold(host, startsAt);

    const result = await capture(hold.appointmentId, buyer.userId);

    expect(result.doubleBookingBlocked).toBeFalsy();
    const row = await prisma.appointmentOccurrence.findUniqueOrThrow({
      where: { id: hold.occurrenceId },
    });
    expect(row.isTentative).toBe(false);
    expect(await overlappingOccupyingPairs(host.expertProfileId)).toBe(0);
  });

  it("confirms a capture into a session the host cancelled", async () => {
    const host = await seedHost();
    const startsAt = futureAt(6, 10);
    const freed = await seedOneToOne(
      "mentorship",
      host,
      await seedLearner(),
      { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
      { status: "APPROVED", isTentative: false },
    );
    // The class-session cancel's shape: the confirmed row stays, stamped cancelled by the host.
    await prisma.$executeRaw`UPDATE "AppointmentOccurrence" SET "hostCancelledAt" = now(), "completionStatus" = 'CANCELLED' WHERE id = ${freed.occurrenceId}`;
    const { buyer, hold } = await seedPaidHold(host, startsAt);

    const result = await capture(hold.appointmentId, buyer.userId);

    expect(result.doubleBookingBlocked).toBeFalsy();
  });

  it("still blocks a capture onto a live confirmed session", async () => {
    const host = await seedHost();
    const startsAt = futureAt(7, 10);
    await seedOneToOne(
      "mentorship",
      host,
      await seedLearner(),
      { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
      { status: "APPROVED", isTentative: false },
    );
    const { buyer, hold } = await seedPaidHold(host, startsAt);

    const result = await capture(hold.appointmentId, buyer.userId);

    expect(result.doubleBookingBlocked).toBe(true);
  });
});

describe("a capture on a mentorship no session of which is placed", () => {
  it.each([
    ["REJECTED", true],
    ["EXPIRED", true],
    ["PENDING", false],
  ] as const)(
    "whose request is %s: money to give back is %s",
    async (status, ended) => {
      const buyer = await seedLearner();
      const { mentorshipId, appointmentId } = await seedPaidMentorship(
        await seedHost(),
        buyer,
        futureAt(1, 0),
      );
      await prisma.mentorship.update({
        where: { id: mentorshipId },
        data: { status },
      });

      const result = await capture(appointmentId, buyer.userId);

      expect(result.capturedAfterTerminal).toBe(ended);
      const row = await prisma.mentorship.findUniqueOrThrow({
        where: { id: mentorshipId },
        select: { status: true },
      });
      expect(row.status).toBe(status);
    },
  );
});
