/**
 * A class session's seat email commits with the change it reports, on real
 * Postgres: the host's cancel and the outcome sweep's void write it in their
 * own transaction, so a failed write rolls the change back for a retry, the
 * retry writes it once, and a later run writes nothing more. Every seat, one
 * funded by an organisation included, gets it as required mail; an accepted
 * co-presenter hears by bell only.
 */
import "./harness-cancel-route";
jest.mock("../../../lib/email/render", () =>
  jest.requireActual("./harness-edges").renderedEmailMock(),
);
jest.mock("../../../lib/email/deliver", () =>
  jest.requireActual("./harness-edges").stageFaultMock(),
);
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import {
  cancelClassSession,
  readHostedClass,
} from "../../../lib/booking/class-sessions";
import {
  decideSlotOutcome,
  OUTCOME_SLOT_SELECT,
} from "../../../lib/booking/session-outcome-sweep";
import { HOUR_MS, seedHost } from "./harness";
import {
  acceptedCoInstructor,
  CLASS_UNDER_WAY as SHAPE,
  seatClassBuyer,
  seedClassUnderWay,
} from "./harness-class-series";
import { stageFault } from "./harness-edges";

afterEach(() => {
  stageFault.emailType = null;
});

/** A class under way with a paying seat, an organisation-funded seat and an accepted co-presenter. */
async function seedClassWithTeam() {
  const host = await seedHost();
  const cls = await seedClassUnderWay(host, SHAPE);
  const seat = await seatClassBuyer(cls, SHAPE);
  const orgSeat = await seatClassBuyer(cls, SHAPE);
  const org = await prisma.organization.create({
    data: { name: "Funding org", slug: `db-tier-${randomUUID()}` },
  });
  await prisma.appointmentParticipant.updateMany({
    where: { appointmentId: cls.appointmentId, userId: orgSeat.userId },
    data: { organizationId: org.id },
  });
  const cohost = await acceptedCoInstructor(cls.classId);
  return { host, cls, seats: [seat.userId, orgSeat.userId], cohost };
}

/** Each cancellation email row on the class as [recipient, category]; a null category is required mail. */
async function cancellationRows(appointmentId: string) {
  const rows = await prisma.emailOutbox.findMany({
    where: {
      emailType: "APPOINTMENT_CANCELLED",
      entityRef: `appointment:${appointmentId}`,
    },
    select: { deliveryUserId: true, deliveryCategory: true },
  });
  return rows
    .map((row) => [row.deliveryUserId, row.deliveryCategory])
    .sort(([a], [b]) => String(a).localeCompare(String(b)));
}

const requiredFor = (userIds: string[]) =>
  [...userIds].sort().map((userId) => [userId, null]);

const statusOf = async (occurrenceId: string) =>
  (
    await prisma.appointmentOccurrence.findUniqueOrThrow({
      where: { id: occurrenceId },
      select: { completionStatus: true },
    })
  ).completionStatus;

it("the host's cancel of one session: a failed email write keeps the session; the retry cancels it with one required email per seat", async () => {
  const { host, cls, seats, cohost } = await seedClassWithTeam();
  const occurrenceId = cls.occurrenceIds[SHAPE.delivered];
  const lookup = await readHostedClass(cls.appointmentId);
  if (!lookup.found) throw new Error("seeded class not found");
  const cancel = () => cancelClassSession(lookup, occurrenceId, host.userId);

  stageFault.emailType = "APPOINTMENT_CANCELLED";
  await expect(cancel()).rejects.toThrow("outbox write failed");
  expect(await statusOf(occurrenceId)).toBe("SCHEDULED");
  expect(await cancellationRows(cls.appointmentId)).toEqual([]);

  stageFault.emailType = null;
  await cancel();
  expect(await statusOf(occurrenceId)).toBe("CANCELLED");
  expect(await cancellationRows(cls.appointmentId)).toEqual(requiredFor(seats));

  await expect(cancel()).rejects.toThrow("can no longer be cancelled");
  expect(await cancellationRows(cls.appointmentId)).toEqual(requiredFor(seats));
  // The co-presenter is told by the team bell; the email is the seats' alone.
  expect(
    await prisma.notificationOutbox.count({
      where: {
        workflowId: "class-session-cancelled",
        recipients: { has: cohost.userId },
      },
    }),
  ).toBe(1);
});

it("the outcome sweep's void of a session an incident took: a failed email write keeps it SCHEDULED; the retry voids it with one required email per seat", async () => {
  const { cls, seats, cohost } = await seedClassWithTeam();
  const occurrenceId = cls.occurrenceIds[SHAPE.delivered];
  const startsAt = new Date(Date.now() - 3 * HOUR_MS);
  await prisma.appointmentOccurrence.update({
    where: { id: occurrenceId },
    data: { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
  });
  const sweep = async () => {
    const slot = await prisma.appointmentOccurrence.findUniqueOrThrow({
      where: { id: occurrenceId },
      select: OUTCOME_SLOT_SELECT,
    });
    return decideSlotOutcome(slot, {
      now: new Date(),
      outages: [
        {
          source: "incident",
          startsAt: new Date(startsAt.getTime() - HOUR_MS),
          endsAt: null,
        },
      ],
    });
  };

  stageFault.emailType = "APPOINTMENT_CANCELLED";
  await expect(sweep()).rejects.toThrow("outbox write failed");
  expect(await statusOf(occurrenceId)).toBe("SCHEDULED");
  expect(await cancellationRows(cls.appointmentId)).toEqual([]);

  stageFault.emailType = null;
  expect(await sweep()).toMatchObject({ kind: "written", moved: true });
  expect(await statusOf(occurrenceId)).toBe("VOIDED");
  expect(await cancellationRows(cls.appointmentId)).toEqual(requiredFor(seats));

  expect(await sweep()).toMatchObject({ kind: "written", moved: false });
  expect(await cancellationRows(cls.appointmentId)).toEqual(requiredFor(seats));
  expect(
    await prisma.notificationOutbox.count({
      where: {
        workflowId: "class-session-cancelled",
        recipients: { has: cohost.userId },
      },
    }),
  ).toBe(1);
});
