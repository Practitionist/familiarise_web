/**
 * Moving a sold class's upcoming sessions to a new weekly pattern in one step:
 * the series twin of the webinar re-time. Every session that is still at
 * least 24 hours away moves in place (its ordinal, Meeting and recordings stay
 * attached) and is stamped `movedAt`; sessions inside 24 hours keep their
 * time. Every seat may leave with a full refund until `retimeDeadlineAt`. The
 * checks, locks and notices are `commitClassMove`'s, shared with the move of
 * chosen sessions.
 */
import { promiseMovedSeries } from "@/lib/booking/class-promise";
import type { Prisma } from "@prisma/client";

import prisma, { type Tx } from "@/lib/prisma";
import type { ViewerZone } from "@/lib/time/viewer-zone";
import { BookingRuleError } from "./booking-rule-error";
import {
  CLASS_CHANGED_MEANWHILE,
  commitClassMove,
  countSeatClashes,
  MOVABLE_SESSION_SELECT,
  MOVABLE_SESSION_WHERE,
  moveRefusal,
  windowsOf,
  type MovableSession,
} from "./class-move";
import type { HostedClass } from "./class-sessions";
import {
  claimEventMove,
  eventMovesLeft,
  RETIMED_REASON,
  SOLD_MOVE_REASON,
} from "./event-move-limit";
import { eventTimeRefusal } from "./event-time-rules";
import { RESCHEDULE_LEAD_TIME_MS } from "./lead-time";
import { extendRetimeLeave, retimeLeaveUntil } from "./retime-leave";
import { readCommittedMove } from "./session-move-record";

export type ClassSeriesRetimeResult = {
  moved: number;
  retimeDeadlineAt: Date;
  attendeesWithClash: number;
};

const movableWhere = (appointmentId: string, now: Date) =>
  ({
    appointmentId,
    ...MOVABLE_SESSION_WHERE,
    startsAt: { gte: new Date(now.getTime() + RESCHEDULE_LEAD_TIME_MS) },
  }) satisfies Prisma.AppointmentOccurrenceWhereInput;

/** Refuses unless the class is still published and the sessions read before the locks are still the movable ones. */
async function assertSnapshotCurrent(
  tx: Tx,
  classId: string,
  appointmentId: string,
  snapshot: readonly MovableSession[],
  now: Date,
): Promise<{ schedulingTimezone: string }> {
  const cls = await tx.class.findUnique({
    where: { id: classId },
    select: { status: true, schedulingTimezone: true },
  });
  if (cls?.status !== "SCHEDULED") throw moveRefusal(CLASS_CHANGED_MEANWHILE);
  const current = await tx.appointmentOccurrence.findMany({
    where: movableWhere(appointmentId, now),
    orderBy: { startsAt: "asc" },
    select: { id: true, startsAt: true, endsAt: true },
  });
  const unchanged =
    current.length === snapshot.length &&
    current.every(
      (row, i) =>
        row.id === snapshot[i].id &&
        row.startsAt.getTime() === snapshot[i].startsAt.getTime() &&
        row.endsAt.getTime() === snapshot[i].endsAt.getTime(),
    );
  if (!unchanged) throw moveRefusal(CLASS_CHANGED_MEANWHILE);
  return { schedulingTimezone: cls.schedulingTimezone };
}

interface ClassSeriesMove {
  hosted: HostedClass;
  starts: Date[];
  actorUserId: string;
  /** The zone a refusal names a time in. */
  viewer?: ViewerZone;
  /** The keyed request's operation, the same on a retry that takes over a crashed run. */
  operationId?: string | null;
}

/** The answer of the move this operation already committed, whatever moved since; null when it committed none. */
async function committedSeriesMove({
  hosted,
  operationId,
}: ClassSeriesMove): Promise<ClassSeriesRetimeResult | null> {
  const move = await readCommittedMove(prisma, operationId);
  if (!move) return null;
  const appointmentId = hosted.appointment.id;
  const rows = await prisma.bookingStatusHistory.findMany({
    where: {
      appointmentId,
      entity: "OCCURRENCE",
      createdAt: move.createdAt,
      reason: { in: [RETIMED_REASON, SOLD_MOVE_REASON] },
    },
    select: { entityId: true },
  });
  const cls = await prisma.class.findUniqueOrThrow({
    where: { id: hosted.cls.id },
    select: { retimeDeadlineAt: true },
  });
  const sessions = await prisma.appointmentOccurrence.findMany({
    where: {
      id: { in: rows.map((row) => row.entityId) },
      ...MOVABLE_SESSION_WHERE,
    },
    select: { startsAt: true, endsAt: true },
  });
  return {
    moved: rows.length,
    retimeDeadlineAt: cls.retimeDeadlineAt ?? move.createdAt,
    attendeesWithClash: await countSeatClashes(appointmentId, sessions),
  };
}

/**
 * Moves the series once per operation: a retry of a run that committed and then died answers as that run would
 * have, and writes nothing, whatever the host moved since.
 */
export async function retimeClassSeries(
  args: ClassSeriesMove,
): Promise<ClassSeriesRetimeResult> {
  const before = await committedSeriesMove(args);
  if (before) return before;
  try {
    return await moveSeriesOnce(args);
  } catch (error) {
    // The first run may have committed while this one was on its way to the locks.
    const meanwhile =
      error instanceof BookingRuleError
        ? await committedSeriesMove(args)
        : null;
    if (meanwhile) return meanwhile;
    throw error;
  }
}

/**
 * Moves the class's movable sessions to `starts` (one per movable session, in
 * order), keeping each session's length. Refuses with RETIME_NOT_ALLOWED when
 * the count differs or the class changed meanwhile, EVENT_TIME_INVALID for an
 * off-grid or too-soon start, SCHEDULE_CONFLICT when the host's or a co-host's
 * calendar is taken, COHOST_OUTSIDE_HOURS when a co-host has not published a
 * new time, HOST_OUTSIDE_HOURS when the organisation picks one the host has not.
 */
async function moveSeriesOnce(
  args: ClassSeriesMove,
): Promise<ClassSeriesRetimeResult> {
  const { hosted, actorUserId, viewer, operationId } = args;
  const appointmentId = hosted.appointment.id;
  const now = new Date();
  const starts = [...args.starts].sort((a, b) => a.getTime() - b.getTime());

  for (const start of starts) {
    const refusal = eventTimeRefusal(start, "retime", now);
    if (refusal) throw new BookingRuleError(refusal.code, refusal.message, 400);
  }

  const cls = await prisma.class.findUnique({
    where: { id: hosted.cls.id },
    select: { status: true },
  });
  if (cls?.status !== "SCHEDULED") {
    throw moveRefusal(
      "Only a published class with upcoming sessions can be moved.",
    );
  }
  // A snapshot to size the windows and locks; the transaction re-reads it.
  const movable: MovableSession[] = await prisma.appointmentOccurrence.findMany(
    {
      where: movableWhere(appointmentId, now),
      orderBy: { startsAt: "asc" },
      select: MOVABLE_SESSION_SELECT,
    },
  );
  if (movable.length === 0) {
    throw moveRefusal(
      "No session is at least 24 hours away, so there is nothing to move. Cancel a session and schedule a make-up instead.",
    );
  }
  if (starts.length !== movable.length) {
    throw moveRefusal(
      `Pick ${movable.length} new times, one for each session at least 24 hours away.`,
    );
  }

  const windows = windowsOf(
    movable.map((session, index) => ({ session, startsAt: starts[index] })),
  );
  if (
    windows.every((w) => w.startsAt.getTime() === w.session.startsAt.getTime())
  ) {
    throw moveRefusal(
      "The sessions are already at these times. Pick a new pattern.",
    );
  }
  let reason = RETIMED_REASON;
  const { attendeesWithClash, outcome } = await commitClassMove({
    hosted,
    windows,
    actorUserId,
    viewer,
    now,
    operationId,
    assertMovable: async (tx) => {
      if (await readCommittedMove(tx, operationId)) {
        throw moveRefusal(CLASS_CHANGED_MEANWHILE);
      }
      const current = await assertSnapshotCurrent(
        tx,
        hosted.cls.id,
        appointmentId,
        movable,
        now,
      );
      reason = await claimEventMove(tx, "class", appointmentId);
      return current;
    },
    reasonOf: () => reason,
    stampMovedAt: true,
    capAdvice: "Spread the sessions across more days.",
    offer: async (tx, _now, seatUserIds) => {
      // Learners are told the new pattern and may leave over it, so it is the promise from here on.
      await promiseMovedSeries(tx, hosted.cls.id, starts);
      const leaveBy = await extendRetimeLeave(
        tx,
        "class",
        hosted.cls.id,
        retimeLeaveUntil(now, windows[0].startsAt),
      );
      return {
        audiences: [{ userIds: seatUserIds, leaveBy }],
        outcome: leaveBy,
      };
    },
    flushTag: "class-series-retime",
  });
  return {
    moved: windows.length,
    retimeDeadlineAt: outcome,
    attendeesWithClash,
  };
}

/** The sessions a series move would touch, for the host's picker: count and length. */
export async function movableClassSessions(
  appointmentId: string,
  now: Date = new Date(),
): Promise<{
  count: number;
  sessionMinutes: number;
  firstStartsAt: Date | null;
  /** How many more times the whole series may move. */
  movesLeft: number;
}> {
  const movesLeft = await eventMovesLeft(prisma, appointmentId);
  const rows = await prisma.appointmentOccurrence.findMany({
    where: {
      appointmentId,
      ...MOVABLE_SESSION_WHERE,
      startsAt: { gte: new Date(now.getTime() + RESCHEDULE_LEAD_TIME_MS) },
    },
    orderBy: { startsAt: "asc" },
    select: { startsAt: true, endsAt: true },
  });
  const first = rows[0];
  return {
    count: rows.length,
    sessionMinutes: first
      ? Math.round((first.endsAt.getTime() - first.startsAt.getTime()) / 60_000)
      : 60,
    firstStartsAt: first?.startsAt ?? null,
    movesLeft,
  };
}
