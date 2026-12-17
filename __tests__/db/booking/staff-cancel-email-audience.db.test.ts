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
import { seedConsultee, seedHost } from "./harness";
import {
  CLASS_UNDER_WAY,
  seatClassBuyer,
  seedClassUnderWay,
  staffCancels,
} from "./harness-class-series";
import { refundOnRowsEachTest } from "./harness-refunds";

refundOnRowsEachTest();

it("emails the seat holder always, and the host and a co-host only as their switches allow", async () => {
  const host = await seedHost();
  const cohost = await seedHost();
  const staff = await seedConsultee();
  const cls = await seedClassUnderWay(host, CLASS_UNDER_WAY);
  const seat = await seatClassBuyer(cls, CLASS_UNDER_WAY);
  const { classPlanId } = await prisma.class.findUniqueOrThrow({
    where: { id: cls.classId },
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
  // The co-host switched booking email off; the host and the seat holder never changed anything.
  await prisma.notificationPreference.create({
    data: { userId: cohost.userId, appointmentReminders: false },
  });

  const res = await staffCancels(staff.userId, cls.appointmentId);
  expect(res.status).toBe(200);

  const rows = await prisma.emailOutbox.findMany({
    where: {
      emailType: "APPOINTMENT_CANCELLED",
      entityRef: `appointment:${cls.appointmentId}`,
    },
    select: { deliveryUserId: true, deliveryCategory: true },
  });
  const categoryOf = new Map(
    rows.map((row) => [row.deliveryUserId, row.deliveryCategory]),
  );
  expect(categoryOf.get(seat.userId)).toBeNull();
  expect(categoryOf.get(host.userId)).toBe("APPOINTMENTS");
  expect(categoryOf.has(cohost.userId)).toBe(false);
});
