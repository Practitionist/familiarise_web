/**
 * A staff cancel of a class, on real Postgres: the seat holder's cancellation
 * email is service mail, and the host's and a co-host's copies follow their
 * own switches. The bell override for the host side is unchanged.
 */
import "./harness-cancel-route";
// The database tier cannot render React email; a stub body lets a switchable copy stage a row.
jest.mock("../../../lib/email/render", () => ({
  renderEmail: async () => ({ html: "<p>notice</p>", text: "notice" }),
}));
import prisma from "../../../lib/prisma";
import {
  futureAt,
  HOUR_MS,
  seedConsultee,
  seedHost,
  seedOneToOne,
} from "./harness";
import { banLearner } from "./harness-ban";
import { cancelFutureEngagementsForUser } from "../../../lib/moderation/cancel-user-engagements";
import {
  CLASS_UNDER_WAY,
  seatClassBuyer,
  seedClassUnderWay,
  staffCancels,
} from "./harness-class-series";
import { refundOnRowsEachTest } from "./harness-refunds";

refundOnRowsEachTest();

/** Each recipient's cancellation email category on the appointment: null is required. */
async function cancellationCategories(appointmentId: string) {
  const rows = await prisma.emailOutbox.findMany({
    where: {
      emailType: "APPOINTMENT_CANCELLED",
      entityRef: `appointment:${appointmentId}`,
    },
    select: { deliveryUserId: true, deliveryCategory: true },
  });
  return new Map(rows.map((row) => [row.deliveryUserId, row.deliveryCategory]));
}

/** An accepted co-instructor on the class's plan who switched booking email off. */
async function mutedCoInstructor(classId: string) {
  const cohost = await seedHost();
  const { classPlanId } = await prisma.class.findUniqueOrThrow({
    where: { id: classId },
    select: { classPlanId: true },
  });
  const invitation = await prisma.collaborator.create({
    data: {
      expertProfileId: cohost.expertProfileId,
      collaboratorType: "CLASS",
      classPlanId,
      role: "CO_INSTRUCTOR",
      tier: "PRESENTER",
      revenueShareBps: 1000,
    },
  });
  await prisma.collaborator.update({
    where: { id: invitation.id },
    data: { status: "ACCEPTED" },
  });
  await prisma.notificationPreference.create({
    data: { userId: cohost.userId, appointmentReminders: false },
  });
  return cohost;
}

it("emails the seat holder always, and the host and a co-host only as their switches allow", async () => {
  const host = await seedHost();
  const staff = await seedConsultee();
  const cls = await seedClassUnderWay(host, CLASS_UNDER_WAY);
  const seat = await seatClassBuyer(cls, CLASS_UNDER_WAY);
  const cohost = await mutedCoInstructor(cls.classId);

  const res = await staffCancels(staff.userId, cls.appointmentId);
  expect(res.status).toBe(200);

  const categoryOf = await cancellationCategories(cls.appointmentId);
  expect(categoryOf.get(seat.userId)).toBeNull();
  expect(categoryOf.get(host.userId)).toBe("APPOINTMENTS");
  expect(categoryOf.has(cohost.userId)).toBe(false);
});

describe("a moderation cancel follows the same email rule", () => {
  it("a banned host's class: the seat holder is always emailed, a co-instructor who switched email off is not", async () => {
    const host = await seedHost();
    const admin = await seedHost();
    const cls = await seedClassUnderWay(host, CLASS_UNDER_WAY);
    const seat = await seatClassBuyer(cls, CLASS_UNDER_WAY);
    const cohost = await mutedCoInstructor(cls.classId);

    await cancelFutureEngagementsForUser(host.userId, {
      initiatedByUserId: admin.userId,
    });

    const categoryOf = await cancellationCategories(cls.appointmentId);
    expect(categoryOf.get(seat.userId)).toBeNull();
    expect(categoryOf.has(cohost.userId)).toBe(false);
  });

  it("a banned learner's consultation: the host who switched email off gets no email", async () => {
    const host = await seedHost();
    const learner = await seedConsultee();
    await prisma.notificationPreference.create({
      data: { userId: host.userId, appointmentReminders: false },
    });
    const startsAt = futureAt(3, 9);
    const booking = await seedOneToOne(
      "consultation",
      host,
      learner,
      { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
      {
        status: "APPROVED",
        isTentative: false,
        payment: { status: "SUCCEEDED", expiresAt: null, amount: 100_000 },
      },
    );

    await banLearner(learner.userId);

    const categoryOf = await cancellationCategories(booking.appointmentId);
    expect(categoryOf.has(host.userId)).toBe(false);
  });
});
