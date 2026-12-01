/** A no-show report on a negative verdict, through the window-close pass and the needs-human read on real Postgres. */
import prisma from "../../../lib/prisma";
import { createOrReuseSupportCase } from "../../../lib/support/case-service";
import { confirmClosedOutcomes } from "../../../lib/booking/session-outcome-sweep";
import { readSessionsNeedingHuman } from "../../../lib/backoffice/session-outcomes";
import {
  HOUR_MS,
  seedConsultee,
  seedHost,
  seedOneToOne,
} from "../booking/harness";
import {
  seatClassBuyer,
  seedClassUnderWay,
} from "../booking/harness-class-series";
import { intakeFor } from "../seed";
import { buildSupportContext } from "../../../lib/support/context";
import { runSupportTurn } from "../../../lib/support/service";
import { releaseEarningsFromHold } from "../../../scripts/earnings/release-earnings";

/** A paid consultation whose call is live now: the learner holds a seat, the host's 80,000-paise earning waits. */
async function seedLiveConsultation() {
  const host = await seedHost();
  const learner = await seedConsultee();
  const booking = await seedOneToOne(
    "consultation",
    host,
    learner,
    {
      startsAt: new Date(Date.now() - 0.5 * HOUR_MS),
      endsAt: new Date(Date.now() + 0.5 * HOUR_MS),
    },
    {
      status: "APPROVED",
      isTentative: false,
      payment: { status: "SUCCEEDED", amount: 100_000, expiresAt: null },
    },
  );
  const earning = await prisma.consultantEarnings.create({
    data: {
      consultantProfileId: host.consultantProfileId,
      paymentId: booking.payment!.id,
      grossAmount: BigInt(100_000),
      platformFeePaise: BigInt(20_000),
      consultantSharePaise: BigInt(80_000),
      cycleOrdinal: 0,
      status: "PENDING",
      holdUntil: new Date(Date.now() - HOUR_MS),
    },
  });
  return { host, learner, booking, earningId: earning.id };
}

/** The call ends: the host waited the hour, the learner never came, Stream's record settled, the verdict is written. */
async function endWithLearnerAbsent(
  booking: { occurrenceId: string },
  hostUserId: string,
) {
  const startsAt = new Date(Date.now() - 2 * HOUR_MS);
  const endsAt = new Date(Date.now() - HOUR_MS);
  await prisma.appointmentOccurrence.update({
    where: { id: booking.occurrenceId },
    data: {
      startsAt,
      endsAt,
      completionStatus: "COMPLETED",
      completedAt: endsAt,
      outcome: "LEARNER_ABSENT",
      outcomeAt: new Date(Date.now() - 0.5 * HOUR_MS),
    },
  });
  const meeting = await prisma.meeting.create({
    data: {
      streamCallId: `occurrence-${booking.occurrenceId}`,
      appointmentOccurrenceId: booking.occurrenceId,
      endedAt: endsAt,
      endedReason: "session_timeout",
      attendanceSettledAt: new Date(Date.now() - 0.6 * HOUR_MS),
    },
  });
  await prisma.meetingPresence.create({
    data: {
      meetingId: meeting.id,
      appointmentOccurrenceId: booking.occurrenceId,
      userId: hostUserId,
      userSessionId: `${hostUserId}-stay`,
      joinedAt: startsAt,
      leftAt: endsAt,
    },
  });
}

const earningStatus = async (id: string) =>
  (await prisma.consultantEarnings.findUniqueOrThrow({ where: { id } })).status;

it("keeps the host's earning PENDING when the learner disputes after a call that was live when they first asked", async () => {
  const live = await seedLiveConsultation();
  const { booking, learner, host } = live;
  // While the call is live no session has ended, so no report opens and nothing is booking-wide.
  await expect(
    runSupportTurn(booking.appointmentId, learner.userId, {
      category: "NO_SHOW",
    }),
  ).rejects.toMatchObject({ body: { code: "SESSION_REQUIRED" } });
  expect(
    await prisma.supportCase.count({
      where: { requesterUserId: learner.userId, category: "NO_SHOW" },
    }),
  ).toBe(0);

  await endWithLearnerAbsent(booking, host.userId);
  const opened = await runSupportTurn(booking.appointmentId, learner.userId, {
    category: "NO_SHOW",
  });
  await runSupportTurn(booking.appointmentId, learner.userId, {
    chosenOptionId: "attended",
    caseId: opened?.threadId,
    appointmentOccurrenceId: opened?.appointmentOccurrenceId ?? undefined,
  });
  expect(
    await prisma.supportCase.findUniqueOrThrow({
      where: { id: opened!.threadId },
    }),
  ).toMatchObject({
    appointmentOccurrenceId: booking.occurrenceId,
    flowReason: "attendee_attended",
  });

  // A control booking with the same strong evidence and no report is confirmed, so the evidence is strong.
  const control = await seedLiveConsultation();
  await endWithLearnerAbsent(control.booking, control.host.userId);

  const afterWindow = new Date(Date.now() + 49 * HOUR_MS);
  const run = await confirmClosedOutcomes(afterWindow, () => false);
  expect(run.errors).toEqual([]);
  const confirmed = async (id: string) =>
    (await prisma.appointmentOccurrence.findUniqueOrThrow({ where: { id } }))
      .outcomeConfirmedAt;
  expect(await confirmed(booking.occurrenceId)).toBeNull();
  expect(await confirmed(control.booking.occurrenceId)).not.toBeNull();

  await releaseEarningsFromHold();
  expect(await earningStatus(live.earningId)).toBe("PENDING");
  expect(await earningStatus(control.earningId)).toBe("READY");
});

it("holds a closed verdict the expert disputed inside its window and lists it for ops with the expert's report", async () => {
  const host = await seedHost();
  const learner = await seedConsultee();
  // Long past, so the row leads the list's oldest-first page.
  const endsAt = new Date("2020-01-06T11:00:00Z");
  const booking = await seedOneToOne(
    "consultation",
    host,
    learner,
    { startsAt: new Date(endsAt.getTime() - HOUR_MS), endsAt },
    { status: "COMPLETED", isTentative: false, completionStatus: "VOIDED" },
  );
  await prisma.appointmentOccurrence.update({
    where: { id: booking.occurrenceId },
    data: {
      outcome: "HOST_ABSENT",
      // The 48-hour window closed an hour ago.
      outcomeAt: new Date(Date.now() - 49 * HOUR_MS),
      voidedAt: new Date(Date.now() - 49 * HOUR_MS),
    },
  });
  const { supportCase } = await createOrReuseSupportCase(
    intakeFor(host.userId, {
      category: "NO_SHOW",
      appointmentId: booking.appointmentId,
      appointmentOccurrenceId: booking.occurrenceId,
    }),
  );
  await prisma.supportCase.update({
    where: { id: supportCase.id },
    data: {
      flowReason: "provider_attended",
      flowReasonAt: new Date(Date.now() - 48 * HOUR_MS),
    },
  });

  const run = await confirmClosedOutcomes(new Date(), () => false);
  expect(run.errors).toEqual([]);
  expect(run.disputed).toBeGreaterThanOrEqual(1);
  const after = await prisma.appointmentOccurrence.findUniqueOrThrow({
    where: { id: booking.occurrenceId },
  });
  expect(after.outcomeConfirmedAt).toBeNull();

  const { items } = await readSessionsNeedingHuman();
  expect(items.find((i) => i.id === booking.occurrenceId)).toMatchObject({
    outcome: "HOST_ABSENT",
    reports: [
      { caseId: supportCase.id, side: "HOST", reason: "provider_attended" },
    ],
  });
});

describe("a seat taken after a class session started", () => {
  const SHAPE = { price: 10_000, sessions: 10, delivered: 3 };
  const DAY_MS = 24 * HOUR_MS;

  /** A class whose first sessions ran ten, nine and eight days ago: one seat was bought before them, one five days ago. */
  async function seedClassWithLateSeat() {
    const host = await seedHost();
    const cls = await seedClassUnderWay(host, SHAPE);
    const original = await seatClassBuyer(cls, SHAPE);
    const late = await seatClassBuyer(cls, SHAPE);
    await prisma.appointmentParticipant.updateMany({
      where: { appointmentId: cls.appointmentId, userId: late.userId },
      data: { createdAt: new Date(Date.now() - 5 * DAY_MS) },
    });
    return { host, cls, original, late };
  }

  /** The host waited the session out and no learner came: a strong learner absence whose report window closed an hour ago. */
  async function recordLearnerAbsent(occurrenceId: string, hostUserId: string) {
    const session = await prisma.appointmentOccurrence.findUniqueOrThrow({
      where: { id: occurrenceId },
      select: { startsAt: true, endsAt: true },
    });
    await prisma.appointmentOccurrence.update({
      where: { id: occurrenceId },
      data: {
        outcome: "LEARNER_ABSENT",
        outcomeAt: new Date(Date.now() - 49 * HOUR_MS),
      },
    });
    const meeting = await prisma.meeting.create({
      data: {
        streamCallId: `occurrence-${occurrenceId}`,
        appointmentOccurrenceId: occurrenceId,
        endedAt: session.endsAt,
        endedReason: "session_timeout",
        attendanceSettledAt: new Date(Date.now() - 50 * HOUR_MS),
      },
    });
    await prisma.meetingPresence.create({
      data: {
        meetingId: meeting.id,
        appointmentOccurrenceId: occurrenceId,
        userId: hostUserId,
        userSessionId: `${hostUserId}-${occurrenceId}`,
        joinedAt: session.startsAt,
        leftAt: session.endsAt,
      },
    });
  }

  /** "I attended", answered inside the session's report window. */
  async function disputes(
    userId: string,
    appointmentId: string,
    occurrenceId: string,
  ) {
    const { supportCase } = await createOrReuseSupportCase(
      intakeFor(userId, {
        category: "NO_SHOW",
        appointmentId,
        appointmentOccurrenceId: occurrenceId,
      }),
    );
    await prisma.supportCase.update({
      where: { id: supportCase.id },
      data: {
        flowReason: "attendee_attended",
        flowReasonAt: new Date(Date.now() - 2 * HOUR_MS),
      },
    });
  }

  const confirmedAt = async (occurrenceId: string) =>
    (
      await prisma.appointmentOccurrence.findUniqueOrThrow({
        where: { id: occurrenceId },
        select: { outcomeConfirmedAt: true },
      })
    ).outcomeConfirmedAt;

  it("cannot hold that session's verdict with a dispute, while the seat that held the session can", async () => {
    const { host, cls, original, late } = await seedClassWithLateSeat();
    const [first, second] = cls.occurrenceIds;
    await recordLearnerAbsent(first, host.userId);
    await recordLearnerAbsent(second, host.userId);
    // Both sessions ran before the late seat existed; only the second is disputed by a seat that held it.
    await disputes(late.userId, cls.appointmentId, first);
    await disputes(original.userId, cls.appointmentId, second);

    const run = await confirmClosedOutcomes(new Date(), () => false);

    expect(run.errors).toEqual([]);
    expect(await confirmedAt(first)).not.toBeNull();
    expect(await confirmedAt(second)).toBeNull();
  });

  it("cannot apply that session's unconfirmed host absence early by agreeing, while the seat that held it can", async () => {
    const { cls, original, late } = await seedClassWithLateSeat();
    const [first] = cls.occurrenceIds;
    const session = await prisma.appointmentOccurrence.update({
      where: { id: first },
      data: {
        completionStatus: "VOIDED",
        outcome: "HOST_ABSENT",
        // Its report window is still open.
        outcomeAt: new Date(Date.now() - 3 * HOUR_MS),
        voidedAt: new Date(Date.now() - 3 * HOUR_MS),
      },
    });
    // The original learner waited the hour out and the host never came: a strong host absence.
    const meeting = await prisma.meeting.create({
      data: {
        streamCallId: `occurrence-${first}`,
        appointmentOccurrenceId: first,
        endedAt: session.endsAt,
        endedReason: "session_timeout",
        attendanceSettledAt: new Date(Date.now() - 4 * HOUR_MS),
      },
    });
    await prisma.meetingPresence.create({
      data: {
        meetingId: meeting.id,
        appointmentOccurrenceId: first,
        userId: original.userId,
        userSessionId: `${original.userId}-${first}`,
        joinedAt: session.startsAt,
        leftAt: session.endsAt,
      },
    });
    const agrees = async (userId: string) => {
      const { supportCase } = await createOrReuseSupportCase(
        intakeFor(userId, {
          category: "NO_SHOW",
          appointmentId: cls.appointmentId,
          appointmentOccurrenceId: first,
        }),
      );
      await prisma.supportCase.update({
        where: { id: supportCase.id },
        data: {
          flowReason: "provider_no_show",
          flowReasonAt: new Date(Date.now() - HOUR_MS),
        },
      });
    };

    await agrees(late.userId);
    expect(
      (await confirmClosedOutcomes(new Date(), () => false)).errors,
    ).toEqual([]);
    expect(await confirmedAt(first)).toBeNull();

    await agrees(original.userId);
    expect(
      (await confirmClosedOutcomes(new Date(), () => false)).errors,
    ).toEqual([]);
    expect(await confirmedAt(first)).not.toBeNull();
  });

  it("is offered no report on that session and cannot open one, while the seat that held it is offered it", async () => {
    const { cls, original, late } = await seedClassWithLateSeat();
    const [first] = cls.occurrenceIds;
    const offered = async (userId: string) =>
      (
        await buildSupportContext(
          "db-tier",
          cls.appointmentId,
          userId,
          "NO_SHOW",
          first,
        )
      )?.reportOccurrenceId;

    expect(await offered(original.userId)).toBe(first);
    expect(await offered(late.userId)).toBeNull();
    await expect(
      runSupportTurn(cls.appointmentId, late.userId, {
        category: "NO_SHOW",
        appointmentOccurrenceId: first,
      }),
    ).rejects.toMatchObject({ body: { code: "SESSION_REQUIRED" } });
    expect(
      await prisma.supportCase.count({
        where: { requesterUserId: late.userId, category: "NO_SHOW" },
      }),
    ).toBe(0);
  });
});
