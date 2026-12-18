/**
 * A class session's seat email commits with the change it reports, on real
 * Postgres: the host's cancel, the outcome sweep's void and the sweep's held
 * verdict write it in their own transaction, so a failed write rolls the change
 * back for a retry, the retry writes it once, and a later run writes nothing
 * more. Every seat it is for, one funded by an organisation included, gets it
 * as required mail; an accepted co-presenter is never emailed.
 */
import "./harness-cancel-route";
jest.mock("../../../lib/email/render", () =>
  jest.requireActual("./harness-edges").renderedEmailMock(),
);
jest.mock("../../../lib/email/deliver", () =>
  jest.requireActual("./harness-edges").stageFaultMock(),
);
import prisma from "../../../lib/prisma";
import {
  cancelClassSession,
  readHostedClass,
} from "../../../lib/booking/class-sessions";
import {
  decideSlotOutcome,
  OUTCOME_SLOT_SELECT,
} from "../../../lib/booking/session-outcome-sweep";
import type { OutageWindow } from "../../../lib/booking/session-outcome";
import { HOUR_MS, seedHost } from "./harness";
import {
  acceptedCoInstructor,
  CLASS_UNDER_WAY as SHAPE,
  seatClassBuyer,
  seedClassUnderWay,
} from "./harness-class-series";
import {
  bellRows,
  emailRows,
  expectEmailCommitsWithChange,
  requiredFor,
  seedFundingOrg,
  type EmailCommitCase,
} from "./harness-email-commit";

/** A class under way with a paying seat, an organisation-funded seat and an accepted co-presenter. */
async function seedClassWithTeam() {
  const host = await seedHost();
  const cls = await seedClassUnderWay(host, SHAPE);
  const seat = await seatClassBuyer(cls, SHAPE);
  const orgSeat = await seatClassBuyer(cls, SHAPE);
  const org = await seedFundingOrg();
  await prisma.appointmentParticipant.updateMany({
    where: { appointmentId: cls.appointmentId, userId: orgSeat.userId },
    data: { organizationId: org.id },
  });
  const cohost = await acceptedCoInstructor(cls.classId);
  return {
    host,
    cls,
    seats: [seat.userId, orgSeat.userId],
    cohost,
    occurrenceId: cls.occurrenceIds[SHAPE.delivered],
  };
}
type ClassWithTeam = Awaited<ReturnType<typeof seedClassWithTeam>>;

/** Moves the class's first undelivered session to three hours ago. */
async function sessionInThePast(occurrenceId: string) {
  const startsAt = new Date(Date.now() - 3 * HOUR_MS);
  const endsAt = new Date(startsAt.getTime() + HOUR_MS);
  await prisma.appointmentOccurrence.update({
    where: { id: occurrenceId },
    data: { startsAt, endsAt },
  });
  return { startsAt, endsAt };
}

/** A recorded session the host and `present` attended in full, settled from the room's own record. */
async function heldRecordedSession(
  team: ClassWithTeam,
  present: string,
): Promise<void> {
  const { startsAt, endsAt } = await sessionInThePast(team.occurrenceId);
  const { classPlanId } = await prisma.class.findUniqueOrThrow({
    where: { id: team.cls.classId },
    select: { classPlanId: true },
  });
  await prisma.classPlan.update({
    where: { id: classPlanId },
    data: { recordingEnabled: true },
  });
  const streamCallId = `occurrence-${team.occurrenceId}`;
  const meeting = await prisma.meeting.create({
    data: {
      streamCallId,
      appointmentOccurrenceId: team.occurrenceId,
      endedAt: endsAt,
      endedReason: "SESSION_TIMEOUT",
      attendanceSettledAt: endsAt,
    },
  });
  await prisma.meetingPresence.createMany({
    data: [team.host.userId, present].map((userId) => ({
      meetingId: meeting.id,
      appointmentOccurrenceId: team.occurrenceId,
      userId,
      userSessionId: `session-${userId}`,
      streamCallId,
      joinedAt: startsAt,
      leftAt: endsAt,
    })),
  });
  await prisma.recording.create({
    data: {
      title: "Session recording",
      durationInMinutes: 60,
      recordedAt: endsAt,
      meetingId: meeting.id,
    },
  });
}

/** The outcome sweep deciding the session, from a fresh read of its row each run. */
const sweep =
  (occurrenceId: string, outages: OutageWindow[] = []) =>
  async () =>
    decideSlotOutcome(
      await prisma.appointmentOccurrence.findUniqueOrThrow({
        where: { id: occurrenceId },
        select: OUTCOME_SLOT_SELECT,
      }),
      { now: new Date(), outages },
    );

const statusOf = (occurrenceId: string) => async () =>
  (
    await prisma.appointmentOccurrence.findUniqueOrThrow({
      where: { id: occurrenceId },
      select: { completionStatus: true },
    })
  ).completionStatus;

const seatRows = (emailType: string, team: ClassWithTeam) => () =>
  emailRows(emailType, `appointment:${team.cls.appointmentId}`);

const movedOnce = (outcome: unknown) =>
  expect(outcome).toMatchObject({ kind: "written", moved: true });
const movesNothing = (outcome: Promise<unknown>) =>
  expect(outcome).resolves.toMatchObject({ kind: "written", moved: false });

const CASES: {
  name: string;
  arrange: (team: ClassWithTeam) => Promise<EmailCommitCase>;
  /** The co-presenter's notice of this change: a bell or nothing, never an email. */
  cohostBell: { workflowId: string; count: number };
}[] = [
  {
    name: "the host's cancel of one session",
    cohostBell: { workflowId: "class-session-cancelled", count: 1 },
    arrange: async (team) => {
      const lookup = await readHostedClass(team.cls.appointmentId);
      if (!lookup.found) throw new Error("seeded class not found");
      return {
        emailType: "APPOINTMENT_CANCELLED",
        run: () =>
          cancelClassSession(lookup, team.occurrenceId, team.host.userId),
        status: statusOf(team.occurrenceId),
        before: "SCHEDULED",
        after: "CANCELLED",
        rows: seatRows("APPOINTMENT_CANCELLED", team),
        bells: bellRows("class-session-cancelled", [
          ...team.seats,
          team.cohost.userId,
        ]),
        expected: requiredFor(team.seats),
        again: (outcome) =>
          expect(outcome).rejects.toThrow("can no longer be cancelled"),
      };
    },
  },
  {
    name: "the outcome sweep's void of a session an incident took",
    cohostBell: { workflowId: "class-session-cancelled", count: 1 },
    arrange: async (team) => {
      const { startsAt } = await sessionInThePast(team.occurrenceId);
      const incident: OutageWindow = {
        source: "incident",
        startsAt: new Date(startsAt.getTime() - HOUR_MS),
        endsAt: null,
      };
      return {
        emailType: "APPOINTMENT_CANCELLED",
        run: sweep(team.occurrenceId, [incident]),
        status: statusOf(team.occurrenceId),
        before: "SCHEDULED",
        after: "VOIDED",
        rows: seatRows("APPOINTMENT_CANCELLED", team),
        bells: bellRows("class-session-cancelled", [
          ...team.seats,
          team.cohost.userId,
        ]),
        expected: requiredFor(team.seats),
        retried: movedOnce,
        again: movesNothing,
      };
    },
  },
  {
    name: "the outcome sweep's held verdict on a recorded session two seats missed",
    cohostBell: { workflowId: "session-missed-recording", count: 0 },
    arrange: async (team) => {
      const present = await seatClassBuyer(team.cls, SHAPE);
      await heldRecordedSession(team, present.userId);
      return {
        emailType: "CLASS_SESSION_MISSED_RECORDING",
        run: sweep(team.occurrenceId),
        status: statusOf(team.occurrenceId),
        before: "SCHEDULED",
        after: "COMPLETED",
        rows: seatRows("CLASS_SESSION_MISSED_RECORDING", team),
        bells: bellRows("session-missed-recording", team.seats),
        // The seat that attended is not told of a recording of what it saw.
        expected: requiredFor(team.seats),
        retried: movedOnce,
        again: movesNothing,
      };
    },
  },
];

it.each(CASES)(
  "$name: a failed email write keeps the session; the retry changes it with one required email per seat it is for",
  async ({ arrange, cohostBell }) => {
    const team = await seedClassWithTeam();
    await expectEmailCommitsWithChange(await arrange(team));
    expect(
      await prisma.notificationOutbox.count({
        where: {
          workflowId: cohostBell.workflowId,
          recipients: { has: team.cohost.userId },
        },
      }),
    ).toBe(cohostBell.count);
  },
);
