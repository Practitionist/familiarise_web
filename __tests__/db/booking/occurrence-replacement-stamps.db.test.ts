/**
 * occurrence_replacement_stamps_on_miss on real Postgres: the refund choice
 * and the one move of a make-up are stored only on a voided or host-cancelled session.
 */
import { isCheckViolation } from "../../../lib/db/pg-errors";
import prisma from "../../../lib/prisma";
import { futureAt, HOUR_MS, seedHost } from "./harness";

async function seedSession(): Promise<string> {
  const host = await seedHost();
  const plan = await prisma.classPlan.create({
    data: {
      title: "Database tier class",
      pricePaise: BigInt(50_000),
      consultantProfileId: host.consultantProfileId,
    },
  });
  const klass = await prisma.class.create({ data: { classPlanId: plan.id } });
  const appointment = await prisma.appointment.create({
    data: { appointmentType: "CLASS", classId: klass.id },
    select: { id: true },
  });
  const startsAt = futureAt(3, 10);
  const occurrence = await prisma.appointmentOccurrence.create({
    data: {
      appointmentId: appointment.id,
      ordinal: 1,
      startsAt,
      endsAt: new Date(startsAt.getTime() + HOUR_MS),
      consultantProfileId: host.consultantProfileId,
    },
    select: { id: true },
  });
  return occurrence.id;
}

const stamps = [
  ["replacementRefundChosenAt", { replacementRefundChosenAt: new Date() }],
  ["replacementMovedAt", { replacementMovedAt: new Date() }],
] as const;

describe("occurrence_replacement_stamps_on_miss", () => {
  it.each(stamps)(
    "a live session refuses %s with 23514",
    async (_name, data) => {
      const id = await seedSession();
      const error = await prisma.appointmentOccurrence
        .update({ where: { id }, data })
        .then(
          () => null,
          (e: unknown) => e,
        );
      expect(isCheckViolation(error)).toBe(true);
    },
  );

  it.each([
    ["voided", { completionStatus: "VOIDED", voidedAt: new Date() }],
    [
      "host-cancelled",
      { completionStatus: "CANCELLED", hostCancelledAt: new Date() },
    ],
  ] as const)("a %s session accepts both stamps", async (_name, miss) => {
    const id = await seedSession();
    await prisma.appointmentOccurrence.update({ where: { id }, data: miss });
    const row = await prisma.appointmentOccurrence.update({
      where: { id },
      data: {
        replacementRefundChosenAt: new Date(),
        replacementMovedAt: new Date(),
      },
      select: { replacementRefundChosenAt: true, replacementMovedAt: true },
    });
    expect(row.replacementRefundChosenAt).toBeInstanceOf(Date);
    expect(row.replacementMovedAt).toBeInstanceOf(Date);
  });
});
