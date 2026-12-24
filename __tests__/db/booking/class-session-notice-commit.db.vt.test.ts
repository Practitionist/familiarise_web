/**
 * A class session's seat email commits with the change it reports, on real
 * Postgres: the host's cancel, the outcome sweep's void and the sweep's held
 * verdict write it in their own transaction, so a failed write or a template
 * that throws rolls the change back for a retry, the retry writes it once, and
 * a later run writes nothing more. Every seat it is for, one funded by an organisation included, gets it
 * as required mail; an accepted co-presenter is never emailed.
 */
import { expect, it, vi } from "vitest";
import "./harness-cancel-route.vt";
vi.mock("../../../lib/email/render", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).markupEmailMock(),
);
vi.mock("../../../lib/email/deliver", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).stageFaultMock(),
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
import { confirmSessionOutcome } from "../../../lib/backoffice/session-outcomes";
import type { OutageWindow } from "../../../lib/booking/session-outcome";
import { HOUR_MS, seedHost } from "./harness";
import {
  acceptedCoInstructor,
  CLASS_UNDER_WAY as SHAPE,
  seatClassBuyer,
  seedClassUnderWay,
} from "./harness-class-series.vt";
import {
  bellRows,
  EMAIL_FAULTS,
  emailRows,
  expectEmailCommitsWithChange,
  requiredFor,
  seedFundingOrg,
  type EmailCommitCase,
} from "./harness-email-commit.vt";
import { largestTransactionOf } from "./harness-statements";
import { stageAndSendRecordingReadyNotifications } from "../../../lib/stream/recording-handlers";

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

/** The session's recording, ready to watch. */
const recordingOf = (meetingId: string, recordedAt: Date) =>
  prisma.recording.create({
    data: {
      title: "Session recording",
      durationInMinutes: 60,
      recordedAt,
      meetingId,
    },
  });

/**
 * A session of a recording plan the host and `present` attended in full, settled from the
 * room's own record; its recording is ready unless `recorded` is false.
 */
async function heldRecordedSession(
  team: ClassWithTeam,
  present: string,
  { recorded = true }: { recorded?: boolean } = {},
): Promise<{ meetingId: string; endsAt: Date }> {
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
  if (recorded) await recordingOf(meeting.id, endsAt);
  return { meetingId: meeting.id, endsAt };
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
        emailType: "CLASS_SESSION_CANCELLED",
        run: sweep(team.occurrenceId, [incident]),
        status: statusOf(team.occurrenceId),
        before: "SCHEDULED",
        after: "VOIDED",
        rows: seatRows("CLASS_SESSION_CANCELLED", team),
        bells: bellRows("class-session-cancelled", [
          ...team.seats,
          team.cohost.userId,
        ]),
        expected: requiredFor(team.seats),
        // An outage is nobody's cancel: the seats read that the session did not count, and the make-up deadline the bell names.
        afterRetry: async () => {
          const email = await prisma.emailOutbox.findFirstOrThrow({
            where: {
              emailType: "CLASS_SESSION_CANCELLED",
              entityRef: `appointment:${team.cls.appointmentId}`,
            },
            select: { subject: true, htmlBody: true },
          });
          expect(email.subject).toMatch(/^Session did not count: /);
          expect(email.htmlBody).toContain(
            "did not run long enough to count as held",
          );
          expect(email.htmlBody).toMatch(
            /has until .+ to schedule a make-up session/,
          );
          expect(email.htmlBody).not.toMatch(/cancel/i);
        },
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
      // Mid-checkout and absent: no entitlement to the session, so nothing at all.
      const unpaid = await seatClassBuyer(team.cls, SHAPE, { unpaid: true });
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
        afterRetry: async () =>
          expect(
            await bellRows("session-missed-recording", [unpaid.userId])(),
          ).toBe(0),
        retried: movedOnce,
        again: movesNothing,
      };
    },
  },
  {
    name: "the outcome sweep's held verdict before the session's recording is ready",
    cohostBell: { workflowId: "session-missed-recording", count: 0 },
    arrange: async (team) => {
      const present = await seatClassBuyer(team.cls, SHAPE);
      const room = await heldRecordedSession(team, present.userId, {
        recorded: false,
      });
      return {
        emailType: "CLASS_SESSION_MISSED_RECORDING",
        run: sweep(team.occurrenceId),
        status: statusOf(team.occurrenceId),
        before: "SCHEDULED",
        after: "COMPLETED",
        rows: seatRows("CLASS_SESSION_MISSED_RECORDING", team),
        // One required absence email at the verdict, recording or not.
        expected: requiredFor(team.seats),
        afterRetry: async () => {
          const email = await prisma.emailOutbox.findFirstOrThrow({
            where: {
              emailType: "CLASS_SESSION_MISSED_RECORDING",
              entityRef: `appointment:${team.cls.appointmentId}`,
            },
            select: { subject: true, htmlBody: true },
          });
          expect(email.subject).toMatch(/^You missed your session: /);
          expect(email.htmlBody).toContain("you were marked absent");
          expect(email.htmlBody).not.toMatch(/is ready/);
          // The bell hands over a recording, so none rings before there is one.
          expect(await bellRows("session-missed-recording", team.seats)()).toBe(
            0,
          );
        },
        retried: movedOnce,
        // The recording that turns up later brings only the ready handler's own notice.
        again: async (outcome) => {
          await movesNothing(outcome);
          const recording = await recordingOf(room.meetingId, room.endsAt);
          await stageAndSendRecordingReadyNotifications(
            {
              id: team.cls.appointmentId,
              class: { id: team.cls.classId },
              organizationId: null,
            },
            recording.id,
          );
          expect(
            await prisma.emailOutbox.count({
              where: {
                emailType: "RECORDING_READY",
                deliveryUserId: { in: team.seats },
              },
            }),
          ).toBe(team.seats.length);
        },
      };
    },
  },
];

it.each(CASES.flatMap((c) => EMAIL_FAULTS.map((fault) => ({ ...c, fault }))))(
  "$name: a failed email $fault keeps the session; the retry changes it with one required email per seat it is for",
  async ({ arrange, cohostBell, fault }) => {
    const team = await seedClassWithTeam();
    await expectEmailCommitsWithChange(await arrange(team), fault);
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

/** A class with `seats` paying seats and its first undelivered session, ready for `door` to change. */
async function classWithSeats(seats: number) {
  const host = await seedHost();
  const cls = await seedClassUnderWay(host, SHAPE);
  for (let i = 0; i < seats; i += 1) await seatClassBuyer(cls, SHAPE);
  return { host, cls, occurrenceId: cls.occurrenceIds[SHAPE.delivered] };
}
type SeatedClass = Awaited<ReturnType<typeof classWithSeats>>;

/** The fewest statements either door's transaction sends for one seat, so a counter that sees nothing fails. */
const ONE_SEAT_FLOOR = 10;

const DOORS: [string, (c: SeatedClass) => Promise<() => Promise<unknown>>][] = [
  [
    "the host's cancel of one session",
    async (c) => {
      const lookup = await readHostedClass(c.cls.appointmentId);
      if (!lookup.found) throw new Error("seeded class not found");
      return () => cancelClassSession(lookup, c.occurrenceId, c.host.userId);
    },
  ],
  [
    "the ops confirm of a void's proposed verdict",
    async (c) => {
      const at = new Date();
      await prisma.appointmentOccurrence.update({
        where: { id: c.occurrenceId },
        data: {
          completionStatus: "VOIDED",
          voidedAt: at,
          outcome: "HOST_ABSENT",
          outcomeAt: at,
          outcomeConfirmedAt: null,
        },
      });
      return () =>
        prisma.$transaction((tx) =>
          confirmSessionOutcome(tx, {
            occurrenceId: c.occurrenceId,
            outcome: "HOST_ABSENT",
          }),
        );
    },
  ],
];

it.each(DOORS)(
  "%s: its transaction screens and writes the seats' email in a fixed number of statements, for 1 seat or 200",
  async (name, door) => {
    const one = await largestTransactionOf(await door(await classWithSeats(1)));
    const many = await largestTransactionOf(
      await door(await classWithSeats(200)),
    );
    process.stderr.write(
      `${name} statements: 1 seat ${one}, 200 seats ${many}\n`,
    );
    expect(one).toBeGreaterThanOrEqual(ONE_SEAT_FLOOR);
    expect(many - one).toBeLessThanOrEqual(2);
  },
  180_000,
);
