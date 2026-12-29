/**
 * @vitest-environment node
 */

/**
 * #1780 row 4 (E-2, E-3) — the host cancels one future session (no deletedAt,
 * so it stays a miss) and schedules its make-up on the same ordinal within 14
 * days; the third miss flags the class once.
 */

import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import "../fixtures/host-time-locks-free";
import { Prisma } from "@prisma/client";

const transition = vi.hoisted(() => vi.fn());
vi.mock("../../lib/booking/transitions", () => ({
  transitionOccurrenceCompletion: (...a: unknown[]) => transition(...a),
}));
const recordSystemError = vi.hoisted(() => vi.fn());
vi.mock("../../lib/enterprise/system-events", () => {
  return {
    recordSystemError: (...a: unknown[]) => recordSystemError(...a),
    recordSystemErrorSafe: (...a: unknown[]) => recordSystemError(...a),
  };
});
vi.mock("../../lib/novu/stage-bell", () => ({ stageBell: vi.fn() }));
// The seats' emails are staged in the change's own transaction; each records what it was asked.
vi.mock("../../lib/email/senders/booking", async () => ({
  ...(await vi.importActual<typeof import("../../lib/email/senders/booking")>(
    "../../lib/email/senders/booking",
  )),
  stageAppointmentCancelledEmailOrAbort: vi.fn(async () => []),
  stageClassExitAvailableEmails: vi.fn(async () => []),
  stageClassSessionEmails: vi.fn(async () => []),
}));
vi.mock("../../lib/payments/payouts/earnings-hold", () => ({
  recomputeEarningsHold: vi.fn(),
}));
vi.mock("../../lib/payments/operations/booking-refund", () => ({
  refundBookingPayment: vi.fn(),
}));
vi.mock("../../utils/appointmentlock", () => ({
  withAppointmentLock: (_id: string, fn: () => unknown) => fn(),
  withEventCheckoutLock: (_key: unknown, fn: () => unknown) => fn(),
  tryLockSlotBatch: vi.fn(async function () {
    return { ok: true, grant: [] };
  }),
  extendSlotInterval: vi.fn(async () => true),
  unlockSlotInterval: vi.fn(async () => undefined),
}));
// The make-up's host check: the calendar is free unless a test says otherwise.
const hostFree = vi.hoisted(() => ({ current: true }));
vi.mock("../../utils/scheduling-engine/ScheduleValidationService", () => ({
  ScheduleValidationService: vi.fn().mockImplementation(function () {
    return {
      revalidateConflicts: async () => ({
        isValid: hostFree.current,
        errors: hostFree.current ? [] : ["busy"],
        warnings: [],
      }),
    };
  }),
}));

const cancelledAt = vi.hoisted(() => new Date(Date.now() - 86_400_000));
const missAt = vi.hoisted(
  () => (misses: number, i: number) =>
    new Date(
      cancelledAt.getTime() - db.missGapDays * (misses - 1 - i) * 86_400_000,
    ),
);
const occurrences = vi.hoisted(
  () => (misses: number) =>
    Array.from({ length: db.N }, (_, i) => {
      // The newest miss may be a void with an outcome (a relabel's target).
      const voided = i === misses - 1 && db.lastMissVoid !== null;
      return {
        id: `occ-${i + 1}`,
        ordinal: i + 1,
        startsAt: new Date(Date.now() + (i + 1) * 86_400_000),
        endsAt: new Date(Date.now() + (i + 1) * 86_400_000 + 3_600_000),
        completionStatus:
          i < misses ? (voided ? "VOIDED" : "CANCELLED") : "SCHEDULED",
        movedAt: null,
        hostCancelledAt: i < misses && !voided ? missAt(misses, i) : null,
        voidedAt: voided ? missAt(misses, i) : null,
        outcome: voided ? db.lastMissVoid : null,
        // An ops relabel confirms the verdict it writes.
        outcomeConfirmedAt: voided ? missAt(misses, i) : null,
      };
    }),
);
const db = vi.hoisted(() => ({
  misses: 3,
  N: 12,
  /** Days between consecutive host misses; the newest lands at `cancelledAt`. */
  missGapDays: 0,
  /** The newest miss's void outcome, or null when it is a host cancel. */
  lastMissVoid: null as string | null,
  /** The voided session's verdict still waits for its confirmation. */
  voidUnconfirmed: false,
  /** When the voided session's verdict was confirmed; null is "as written". */
  voidConfirmedAt: null as Date | null,
  flagged: null as Record<string, unknown> | null,
  /** The plan's team, as the recipients helper reads it. */
  team: [] as string[],
  occurrenceCreate: vi.fn(),
  /** The class wrapper's row lock the miss ledger takes. */
  rowLock: vi.fn(async (..._a: unknown[]) => 1),
  /** The missed session's own host profile, as the make-up's pre-read sees it. */
  sourceProfile: null as string | null,
  /** Live learner seats on the class, as the cancel door counts them. */
  liveSeats: 1,
  /** Further confirmed sessions of the class, beside the one a day it holds. */
  moreSessions: [] as {
    id: string;
    startsAt: Date;
    completionStatus: string;
  }[],
}));
vi.mock("../../lib/prisma", () => {
  const tx = {
    $executeRaw: (...a: unknown[]) => db.rowLock(...a),
    appointmentOccurrence: {
      findUniqueOrThrow: async () => ({ startsAt: new Date() }),
      // The voided session as written: an ops verdict, confirmed when written, unless the case says otherwise.
      findUnique: async () => ({
        startsAt: new Date("2026-11-01T04:30:00Z"),
        voidedAt: new Date("2026-11-01T12:00:00Z"),
        outcome: db.lastMissVoid,
        outcomeConfirmedAt: db.voidUnconfirmed
          ? null
          : (db.voidConfirmedAt ?? new Date()),
      }),
      findMany: async () => [...occurrences(db.misses), ...db.moreSessions],
      findFirst: async () => ({
        ordinal: 5,
        startsAt: new Date(),
        endsAt: new Date(Date.now() + 3_600_000),
        completionStatus: "CANCELLED",
        hostCancelledAt: cancelledAt,
        seatsSettledAt: null,
        expertProfileId: "cp-1",
      }),
      create: (...a: unknown[]) => db.occurrenceCreate(...a),
    },
    appointment: {
      findUnique: async () => ({
        class: { classPlan: { totalSessions: db.N } },
      }),
      // The attendee's own calendar is free at the make-up time.
      findFirst: async () => null,
    },
    expertProfile: { findMany: async () => [] },
    collaborator: {
      // Answers the recipients read only; the batch and calendar reads see no co-host.
      findMany: async (args: {
        select: { expertProfile?: { select: { userId?: boolean } } };
      }) =>
        args.select.expertProfile?.select.userId
          ? db.team.map((userId) => ({ expertProfile: { userId } }))
          : [],
    },
    class: {
      updateMany: async () => ({ count: 1 }),
      // The free leave a make-up opens is read back after it is written.
      findUnique: async () => ({
        retimeDeadlineAt: null,
        schedulingTimezone: "Asia/Kolkata",
      }),
    },
    appointmentParticipant: {
      findMany: async () => (db.liveSeats > 0 ? [{ userId: "u-1" }] : []),
      count: async () => db.liveSeats,
    },
    systemEvent: {
      findFirst: async () => db.flagged,
      findMany: async () => (db.flagged ? [db.flagged] : []),
    },
    user: { findMany: async () => [] },
    emailOutbox: { create: async () => ({ id: "fe-1" }) },
  };
  return {
    __esModule: true,
    default: {
      $transaction: async (fn: (t: unknown) => unknown) => fn(tx),
      appointmentOccurrence: {
        findFirst: async () => ({
          startsAt: new Date(),
          endsAt: new Date(Date.now() + 3_600_000),
          expertProfileId: db.sourceProfile,
        }),
      },
      collaborator: { findMany: async () => [] },
      user: { findMany: async () => [] },
      emailOutbox: { create: async () => ({ id: "fe-1" }) },
    },
  };
});

import prisma from "@/lib/prisma";
import {
  cancelClassSession,
  onClassSessionVoided,
  onClassVoidConfirmed,
  reliabilityFlagDue,
  scheduleClassMakeUp,
  type HostedClass,
} from "@/lib/booking/class-sessions";

const hosted = {
  found: true,
  appointment: { id: "apt-1", organizationId: null },
  cls: {
    id: "cls-1",
    classPlan: {
      id: "plan-1",
      title: "Python",
      expertProfileId: "cp-1",
      expertProfile: { user: { id: "u-host", name: "Host" } },
    },
  },
} as unknown as HostedClass;

beforeEach(() => {
  vi.clearAllMocks();
  db.misses = 3;
  db.N = 12;
  db.missGapDays = 0;
  db.lastMissVoid = null;
  db.voidUnconfirmed = false;
  db.voidConfirmedAt = null;
  db.flagged = null;
  db.team = [];
  db.sourceProfile = null;
  db.liveSeats = 1;
  db.moreSessions = [];
  hostFree.current = true;
});

it("refuses a make-up on a day the class already meets twice, and writes nothing", async () => {
  const start = new Date(
    Math.ceil((cancelledAt.getTime() + 5 * 86_400_000) / 1_800_000) * 1_800_000,
  );
  // Two confirmed sessions at the same instant are on the make-up's day in any zone.
  db.moreSessions = ["occ-am", "occ-pm"].map((id) => ({
    id,
    startsAt: start,
    completionStatus: "SCHEDULED",
  }));
  await expect(
    scheduleClassMakeUp(hosted, "occ-5", start),
  ).rejects.toMatchObject({
    code: "EVENT_TIME_INVALID",
    httpStatus: 400,
    message:
      "A class can meet at most 2 times a day. Pick another day for the make-up.",
  });
  expect(db.occurrenceCreate).not.toHaveBeenCalled();
});

describe("a class nobody holds a seat on", () => {
  beforeEach(() => {
    db.liveSeats = 0;
  });

  it("refuses the session cancel and points the host at Timings, writing nothing", async () => {
    transition.mockResolvedValue(1);
    await expect(
      cancelClassSession(hosted, "occ-5", "u-host"),
    ).rejects.toMatchObject({
      code: "USE_TIMINGS",
      httpStatus: 409,
      message:
        "This class has no learners yet, so one session can't be cancelled on its own. Use Set times to change the class instead.",
    });
    expect(transition).not.toHaveBeenCalled();
  });

  it("still places the make-up of a session cancelled earlier", async () => {
    db.occurrenceCreate.mockResolvedValue({ id: "occ-make-up" });
    const start = new Date(
      Math.ceil((cancelledAt.getTime() + 5 * 86_400_000) / 1_800_000) *
        1_800_000,
    );
    await expect(
      scheduleClassMakeUp(hosted, "occ-5", start),
    ).resolves.toMatchObject({ occurrenceId: "occ-make-up" });
  });
});

it("refuses a session that is no longer SCHEDULED and in the future", async () => {
  transition.mockResolvedValue(0);
  await expect(
    cancelClassSession(hosted, "occ-5", "u-host"),
  ).rejects.toMatchObject({
    code: "SESSION_NOT_CANCELLABLE",
  });
});

it("cancels without deletedAt, and the third miss flags the class exactly once", async () => {
  transition.mockResolvedValue(1);
  await cancelClassSession(hosted, "occ-3", "u-host");
  const args = transition.mock.calls[0][1];
  expect(args.fromIn).toEqual(["SCHEDULED"]);
  expect(args.where.startsAt).toEqual({ gt: expect.any(Date) });
  expect(args.data).toEqual({ hostCancelledAt: expect.any(Date) });
  expect(recordSystemError).toHaveBeenCalledTimes(1);

  db.flagged = { id: "evt-1" };
  db.misses = 4;
  await cancelClassSession(hosted, "occ-4", "u-host");
  expect(recordSystemError).toHaveBeenCalledTimes(1);
});

/** The learners' exit-right bells staged by the last cancel. */
const bells = (await import("../../lib/novu/stage-bell")) as unknown as {
  stageBell: Mock;
};
const exitBells = () =>
  bells.stageBell.mock.calls.filter(
    ([, bell]) => bell.workflowId === "class-exit-available",
  );

const senders =
  (await import("../../lib/email/senders/booking")) as unknown as {
    stageAppointmentCancelledEmailOrAbort: Mock;
    stageClassExitAvailableEmails: Mock;
    stageClassSessionEmails: Mock;
  };
/** The args each email stager was asked to stage, in order. */
const exitEmails = () =>
  senders.stageClassExitAvailableEmails.mock.calls.map(([, args]) => args);
const voidEmails = () =>
  senders.stageClassSessionEmails.mock.calls.map(([, args]) => args);

it("tells the learners once: on the miss that first trips the exit right", async () => {
  transition.mockResolvedValue(1);
  db.misses = 3;
  const tripped = await cancelClassSession(hosted, "occ-3", "u-host");
  expect(tripped).toMatchObject({ misses: 3, exitRight: true });
  expect(exitBells()).toHaveLength(1);
  expect(exitEmails()).toEqual([
    expect.objectContaining({ userIds: ["u-1"], missedCount: 3 }),
  ]);

  vi.clearAllMocks();
  db.misses = 4;
  const later = await cancelClassSession(hosted, "occ-4", "u-host");
  expect(later).toMatchObject({ misses: 4, exitRight: true });
  expect(exitBells()).toHaveLength(0);
  expect(exitEmails()).toHaveLength(0);
});

it("a 100-session class: 3 host misses a month apart give no exit right, 3 inside 30 days do", async () => {
  transition.mockResolvedValue(1);
  db.N = 100;
  db.misses = 3;
  db.missGapDays = 31;
  const spread = await cancelClassSession(hosted, "occ-3", "u-host");
  expect(spread).toMatchObject({ exitRight: false });
  expect(exitBells()).toHaveLength(0);
  expect(recordSystemError).not.toHaveBeenCalled();

  db.missGapDays = 10;
  const clustered = await cancelClassSession(hosted, "occ-3", "u-host");
  expect(clustered).toMatchObject({ exitRight: true });
  expect(exitBells()).toHaveLength(1);
  expect(recordSystemError).toHaveBeenCalledTimes(1);
});

it("a 100-session class with misses spread out trips at the 15th miss, not the 14th", async () => {
  transition.mockResolvedValue(1);
  db.N = 100;
  db.missGapDays = 31;
  db.misses = 14;
  expect(await cancelClassSession(hosted, "occ-14", "u-host")).toMatchObject({
    exitRight: false,
  });
  db.misses = 15;
  expect(await cancelClassSession(hosted, "occ-15", "u-host")).toMatchObject({
    exitRight: true,
  });
  expect(exitBells()).toHaveLength(1);
});

it("takes the class wrapper's row lock before reading the miss ledger", async () => {
  transition.mockResolvedValue(1);
  await cancelClassSession(hosted, "occ-3", "u-host");
  const [sql] = db.rowLock.mock.calls[0] as [TemplateStringsArray];
  expect(sql.join("?")).toMatch(
    /FROM "Appointment" WHERE id = \? FOR NO KEY UPDATE/,
  );
});

const relabel = (occurrenceId: string) =>
  prisma.$transaction((tx) =>
    onClassSessionVoided(tx, {
      appointmentId: "apt-1",
      occurrenceId,
      startsAt: new Date(),
      voidedAt: new Date(),
      hostAttributed: true,
      relabelled: true,
    }),
  );

it("an ops relabel that blames an existing void on the host trips the 30-day window once", async () => {
  db.N = 100;
  db.misses = 3;
  db.missGapDays = 5;
  db.lastMissVoid = "HOST_ABSENT";
  await relabel("occ-3");
  expect(exitEmails()).toHaveLength(1);
  expect(exitBells()).toHaveLength(1);
});

it("a relabel on a class whose right already stood sends nothing", async () => {
  db.N = 100;
  db.misses = 4;
  db.missGapDays = 5;
  db.lastMissVoid = "HOST_ABSENT";
  await relabel("occ-4");
  expect(exitEmails()).toHaveLength(0);
  expect(exitBells()).toHaveLength(0);
});

// #1771 — after an ops clear, a later host cancellation re-flags; none does not.
it("re-flags after a clear only on a later host cancellation", async () => {
  transition.mockResolvedValue(1);
  const clearedAt = new Date(Date.now() - 3_600_000);
  db.flagged = { createdAt: clearedAt, context: { cleared: true } };
  db.misses = 4;
  await cancelClassSession(hosted, "occ-4", "u-host");
  expect(recordSystemError).toHaveBeenCalledTimes(1);
  const before = new Date(clearedAt.getTime() - 60_000);
  expect(
    reliabilityFlagDue(
      [{ createdAt: clearedAt, context: { cleared: true } }],
      before,
    ),
  ).toBe(false);
});

it("makes up on the source ordinal; a second make-up and a late one are refused", async () => {
  const inDays = (d: number) =>
    // Make-up starts sit on the half-hour grid, like every host-set time.
    new Date(
      Math.ceil((cancelledAt.getTime() + d * 86_400_000) / 1_800_000) *
        1_800_000,
    );
  db.occurrenceCreate.mockResolvedValue({ id: "occ-make-up" });
  await scheduleClassMakeUp(hosted, "occ-5", inDays(5));
  expect(db.occurrenceCreate.mock.calls[0][0].data.ordinal).toBe(5);

  db.occurrenceCreate.mockRejectedValue(
    new Prisma.PrismaClientKnownRequestError("unique", {
      code: "P2002",
      clientVersion: "7",
    }),
  );
  await expect(
    scheduleClassMakeUp(hosted, "occ-5", inDays(5)),
  ).rejects.toMatchObject({ code: "MAKEUP_EXISTS" });
  await expect(
    scheduleClassMakeUp(hosted, "occ-5", inDays(15)),
  ).rejects.toMatchObject({ code: "MAKEUP_WINDOW_LAPSED" });
});

it("tells the plan's team of a cancelled session and of its make-up, once and never as a required notice", async () => {
  // "u-1" also holds a seat, so the seat's bell is the one it gets.
  db.team = ["u-cohost", "u-1"];
  const { stageBell } = (await import("../../lib/novu/stage-bell")) as {
    stageBell: Mock;
  };
  const teamBells = () =>
    stageBell.mock.calls
      .map(([, bell]) => bell)
      .filter((bell) => bell.recipients.includes("u-cohost"));

  await cancelClassSession(hosted, "occ-4", "u-host");
  expect(teamBells()).toEqual([
    expect.objectContaining({
      workflowId: "class-session-cancelled",
      recipients: ["u-cohost"],
    }),
  ]);
  expect(teamBells()[0]).not.toHaveProperty("required");
  // The team's own sentence: no make-up deadline or refund is promised to it.
  expect(teamBells()[0].payload).toMatchObject({ forTeam: true });

  stageBell.mockClear();
  db.occurrenceCreate.mockResolvedValue({ id: "occ-make-up" });
  await scheduleClassMakeUp(
    hosted,
    "occ-5",
    new Date(
      Math.ceil((cancelledAt.getTime() + 5 * 86_400_000) / 1_800_000) *
        1_800_000,
    ),
  );
  expect(teamBells()).toEqual([
    expect.objectContaining({
      workflowId: "class-makeup-scheduled",
      recipients: ["u-cohost"],
    }),
  ]);
  // The free-leave offer is the seats' alone.
  expect(teamBells()[0].payload).not.toHaveProperty("leaveBy");
});

it("tells the plan's team that a session did not count, in its own sentence and not as a required notice", async () => {
  db.team = ["u-cohost", "u-1"];
  const { stageBell } = (await import("../../lib/novu/stage-bell")) as {
    stageBell: Mock;
  };
  stageBell.mockClear();

  await relabel("occ-3");

  const toTeam = stageBell.mock.calls
    .map(([, bell]) => bell)
    .filter((bell) => bell.recipients.includes("u-cohost"));
  expect(toTeam).toEqual([
    expect.objectContaining({
      workflowId: "class-session-cancelled",
      recipients: ["u-cohost"],
      dedupeKey: "occ-void:occ-3:team",
      payload: expect.objectContaining({ forTeam: true, voided: true }),
    }),
  ]);
  expect(toTeam[0]).not.toHaveProperty("required");
  expect(toTeam[0].payload).not.toHaveProperty("makeUpBy");
});

it("a void awaiting its confirmation promises seat holders no make-up date; the confirmation tells them, 14 days from itself", async () => {
  db.lastMissVoid = "CUT_SHORT";
  db.voidUnconfirmed = true;
  const { stageBell } = (await import("../../lib/novu/stage-bell")) as {
    stageBell: Mock;
  };
  const toSeats = () =>
    stageBell.mock.calls
      .map(([, bell]) => bell)
      .filter((bell) => bell.dedupeKey === "occ-void:occ-3");

  await prisma.$transaction((tx) =>
    onClassSessionVoided(tx, {
      appointmentId: "apt-1",
      occurrenceId: "occ-3",
      startsAt: new Date("2026-11-01T04:30:00Z"),
      voidedAt: new Date("2026-11-01T12:00:00Z"),
      hostAttributed: true,
    }),
  );
  expect(toSeats()).toEqual([]);
  expect(voidEmails()).toEqual([]);

  await prisma.$transaction((tx) =>
    onClassVoidConfirmed(tx, {
      appointmentId: "apt-1",
      occurrenceId: "occ-3",
      confirmedAt: new Date("2026-11-21T04:30:00Z"),
    }),
  );
  expect(toSeats()).toEqual([
    expect.objectContaining({
      workflowId: "class-session-cancelled",
      recipients: ["u-1"],
      payload: expect.objectContaining({
        voided: true,
        // The bell opens the class booking itself.
        appointmentId: "apt-1",
        // 21 Nov plus 14 days.
        makeUpBy: expect.stringContaining("5 Dec"),
      }),
    }),
  ]);
  // The email says what the bell says: the session did not count, and the same make-up deadline.
  expect(voidEmails()).toEqual([
    expect.objectContaining({
      appointmentId: "apt-1",
      userIds: ["u-1"],
      kind: "CANCELLED",
      voided: true,
      makeUpBy: new Date("2026-12-05T04:30:00Z"),
    }),
  ]);
});

it("a relabel of a void confirmed earlier names the make-up date its window already had, not 14 days from the relabel", async () => {
  db.lastMissVoid = "CUT_SHORT";
  db.voidConfirmedAt = new Date("2026-11-21T04:30:00Z");
  const { stageBell } = (await import("../../lib/novu/stage-bell")) as {
    stageBell: Mock;
  };

  await prisma.$transaction((tx) =>
    onClassSessionVoided(tx, {
      appointmentId: "apt-1",
      occurrenceId: "occ-3",
      startsAt: new Date("2026-11-01T04:30:00Z"),
      voidedAt: new Date("2026-11-28T04:30:00Z"),
      hostAttributed: true,
      relabelled: true,
    }),
  );

  const toSeats = stageBell.mock.calls
    .map(([, bell]) => bell)
    .filter((bell) => bell.dedupeKey === "occ-void:occ-3");
  // 21 Nov plus 14 days, not 28 Nov plus 14.
  expect(toSeats[0].payload.makeUpBy).toContain("5 Dec");
});

it("refuses a make-up onto host time any other booking holds, and takes the host's atoms first", async () => {
  const lock = (await import("../../utils/appointmentlock")) as unknown as {
    tryLockSlotBatch: Mock;
  };
  const inDays = (d: number) =>
    // Make-up starts sit on the half-hour grid, like every host-set time.
    new Date(
      Math.ceil((cancelledAt.getTime() + d * 86_400_000) / 1_800_000) *
        1_800_000,
    );
  hostFree.current = false;
  await expect(
    scheduleClassMakeUp(hosted, "occ-5", inDays(5)),
  ).rejects.toMatchObject({ code: "SCHEDULE_CONFLICT" });
  expect(db.occurrenceCreate).not.toHaveBeenCalled();
  const [entries] = lock.tryLockSlotBatch.mock.calls[0] as [
    { expertProfileId: string; startsAt: Date }[],
  ];
  expect(entries).toEqual([
    expect.objectContaining({
      expertProfileId: "cp-1",
      startsAt: inDays(5),
    }),
  ]);
});

it("refuses a make-up when the host's time is held by an in-flight booking", async () => {
  const lock = (await import("../../utils/appointmentlock")) as unknown as {
    tryLockSlotBatch: Mock;
  };
  lock.tryLockSlotBatch.mockResolvedValueOnce({ ok: false, heldKeys: ["k"] });
  const inDays = (d: number) =>
    // Make-up starts sit on the half-hour grid, like every host-set time.
    new Date(
      Math.ceil((cancelledAt.getTime() + d * 86_400_000) / 1_800_000) *
        1_800_000,
    );
  await expect(scheduleClassMakeUp(hosted, "occ-5", inDays(5))).rejects.toThrow(
    /being booked right now/,
  );
  expect(db.occurrenceCreate).not.toHaveBeenCalled();
});

it("locks the host the make-up is written under, not the plan's current owner", async () => {
  const lock = (await import("../../utils/appointmentlock")) as unknown as {
    tryLockSlotBatch: Mock;
  };
  db.sourceProfile = "cp-source-host";
  db.occurrenceCreate.mockResolvedValue({ id: "occ-make-up" });
  const inDays = (d: number) =>
    // Make-up starts sit on the half-hour grid, like every host-set time.
    new Date(
      Math.ceil((cancelledAt.getTime() + d * 86_400_000) / 1_800_000) *
        1_800_000,
    );

  await scheduleClassMakeUp(hosted, "occ-5", inDays(5));

  const [entries] = lock.tryLockSlotBatch.mock.calls[0] as [
    { expertProfileId: string }[],
  ];
  expect(entries.map((e) => e.expertProfileId)).toEqual(["cp-source-host"]);
});

it("a seat holder who cancels the session themself keeps their own switches", async () => {
  db.misses = 1;
  await cancelClassSession(hosted, "occ-1", "u-1");

  const { stageBell } = (await import("../../lib/novu/stage-bell")) as {
    stageBell: Mock;
  };
  const cancelBell = stageBell.mock.calls.find(
    ([, args]) => args.dedupeKey === "occ-cancel:occ-1",
  );
  expect(cancelBell?.[1].recipients).toEqual(["u-1"]);
  expect(cancelBell?.[1].required).toBeUndefined();
});
