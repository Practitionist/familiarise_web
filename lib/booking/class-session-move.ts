/**
 * The host moves chosen sessions of a sold class, each once, at least 24 hours
 * ahead, to a time the host and every co-host are free at and every co-host
 * has published; the host's own hours only warn, on the screen.
 * The other sessions stay. A learner who bought before the move may take a
 * moved session's own share back (`moved-session-share.ts`); the class keeps
 * its normal leave terms, so the rows are not stamped `movedAt`.
 */
import prisma, { type Tx } from "@/lib/prisma";
import type { ViewerZone } from "@/lib/time/viewer-zone";
import { seatHoldingParticipant } from "@/utils/scheduling-engine/occupancyPolicy";
import { BookingRuleError } from "./booking-rule-error";
import {
  CLASS_CHANGED_MEANWHILE,
  clashingAttendees,
  commitClassMove,
  MOVABLE_SESSION_SELECT,
  MOVABLE_SESSION_WHERE,
  moveRefusal,
  windowsOf,
  type SessionWindow,
} from "./class-move";
import type { HostedClass } from "./class-sessions";
import { eventTimeRefusal } from "./event-time-rules";
import { RESCHEDULE_LEAD_TIME_MS } from "./lead-time";
import { MISS_WHERE } from "./misses";
import { liveLearnerSeat } from "./participants";
import { seatsWithShareIn } from "./moved-session-share";
import { readSessionMoves, sessionMoveReason } from "./session-move-record";

export interface MovedClassSessions {
  moved: { occurrenceId: string; from: Date; to: Date }[];
  attendeesWithClash: number;
}

type RequestedMove = { occurrenceId: string; startsAt: Date };

const invalidTime = (message: string) =>
  new BookingRuleError("EVENT_TIME_INVALID", message, 400);

/** Moves every listed session or none; the same list again answers as the first time and writes nothing. */
export async function moveClassSessions(args: {
  hosted: HostedClass;
  moves: readonly RequestedMove[];
  actorUserId: string;
  /** The zone a refusal names a time in. */
  viewer?: ViewerZone;
}): Promise<MovedClassSessions> {
  try {
    return await moveOnce(args);
  } catch (error) {
    // A session already moved refuses, so only this exact list, all in place, answers again.
    const again =
      error instanceof BookingRuleError
        ? await alreadyMoved(args.hosted.appointment.id, args.moves)
        : null;
    if (again) return again;
    throw error;
  }
}

async function moveOnce({
  hosted,
  moves,
  actorUserId,
  viewer,
}: Parameters<typeof moveClassSessions>[0]): Promise<MovedClassSessions> {
  const appointmentId = hosted.appointment.id;
  const ids = moves.map((m) => m.occurrenceId);
  if (new Set(ids).size !== ids.length) {
    throw invalidTime("Give each session one new time.");
  }
  // A snapshot to size the windows and locks; the transaction re-reads it.
  const rows = await prisma.appointmentOccurrence.findMany({
    where: { id: { in: ids }, appointmentId, ...MOVABLE_SESSION_WHERE },
    select: MOVABLE_SESSION_SELECT,
  });
  const byId = new Map(rows.map((row) => [row.id, row]));
  const windows = windowsOf(
    moves.map(({ occurrenceId, startsAt }) => {
      const session = byId.get(occurrenceId);
      if (!session) {
        throw moveRefusal("Only an upcoming session of this class can move.");
      }
      return { session, startsAt };
    }),
  );
  const { attendeesWithClash } = await commitClassMove({
    hosted,
    windows,
    actorUserId,
    viewer,
    assertMovable: (tx, now) => assertEachMayMove(tx, hosted, windows, now),
    reasonOf: (session) => sessionMoveReason(session.startsAt),
    stampMovedAt: false,
    onlySessions: true,
    capAdvice: "Pick another day.",
    offer: async (tx, _now, seatUserIds) => {
      const withShare = await seatsWithShareIn(tx, appointmentId, ids);
      const [offered, rest] = [true, false].map((share) =>
        seatUserIds.filter((id) => withShare.has(id) === share),
      );
      return {
        audiences: [
          { userIds: offered, shareBack: true as const },
          { userIds: rest },
        ],
        outcome: undefined,
      };
    },
    flushTag: "class-session-move",
  });
  return {
    moved: windows.map(({ session, startsAt }) => ({
      occurrenceId: session.id,
      from: session.startsAt,
      to: startsAt,
    })),
    attendeesWithClash,
  };
}

/** The class is published and sold, and each session is unchanged, 24 hours away, no make-up and not moved before. */
async function assertEachMayMove(
  tx: Tx,
  hosted: HostedClass,
  windows: readonly SessionWindow[],
  now: Date,
): Promise<{ schedulingTimezone: string }> {
  const appointmentId = hosted.appointment.id;
  const cls = await tx.class.findUnique({
    where: { id: hosted.cls.id },
    select: { status: true, schedulingTimezone: true },
  });
  if (cls?.status !== "SCHEDULED") {
    throw moveRefusal("Only a published class can have a session moved.");
  }
  const liveSeats = await tx.appointmentParticipant.count({
    where: { appointmentId, ...liveLearnerSeat() },
  });
  if (liveSeats === 0) {
    throw new BookingRuleError(
      "USE_TIMINGS",
      "This class has no learners yet, so change its times with Timings instead.",
    );
  }
  const ids = windows.map(({ session }) => session.id);
  const current = await tx.appointmentOccurrence.findMany({
    where: { id: { in: ids }, appointmentId, ...MOVABLE_SESSION_WHERE },
    select: { id: true, ordinal: true, startsAt: true, endsAt: true },
  });
  const byId = new Map(current.map((row) => [row.id, row]));
  const missed = await tx.appointmentOccurrence.findMany({
    where: {
      appointmentId,
      ordinal: { in: current.map((row) => row.ordinal) },
      ...MISS_WHERE,
    },
    select: { ordinal: true },
  });
  const madeUp = new Set(missed.map((row) => row.ordinal));
  const movedBefore = await readSessionMoves(tx, ids);
  for (const { session, startsAt } of windows) {
    const row = byId.get(session.id);
    if (
      row?.startsAt.getTime() !== session.startsAt.getTime() ||
      row.endsAt.getTime() !== session.endsAt.getTime()
    ) {
      throw moveRefusal(CLASS_CHANGED_MEANWHILE);
    }
    if (madeUp.has(row.ordinal)) {
      throw moveRefusal(
        "A make-up can't be moved. Cancel it and schedule another one.",
      );
    }
    if (movedBefore.has(session.id)) {
      throw moveRefusal(
        "This session was already moved once. Cancel it and schedule a make-up instead.",
      );
    }
    if (row.startsAt.getTime() < now.getTime() + RESCHEDULE_LEAD_TIME_MS) {
      throw moveRefusal(
        "A session can only move while it is at least 24 hours away. Cancel it and schedule a make-up instead.",
      );
    }
    if (startsAt.getTime() === row.startsAt.getTime()) {
      throw invalidTime("This session is already at that time. Pick another.");
    }
    const refusal = eventTimeRefusal(startsAt, "retime", now);
    if (refusal) throw invalidTime(refusal.message);
  }
  return { schedulingTimezone: cls.schedulingTimezone };
}

/** The first answer again when every listed session already moved to the time asked for; else null. */
async function alreadyMoved(
  appointmentId: string,
  moves: readonly RequestedMove[],
): Promise<MovedClassSessions | null> {
  const ids = moves.map((m) => m.occurrenceId);
  const rows = await prisma.appointmentOccurrence.findMany({
    where: { id: { in: ids }, appointmentId, ...MOVABLE_SESSION_WHERE },
    select: { id: true, startsAt: true, endsAt: true },
  });
  const records = await readSessionMoves(prisma, ids);
  const moved = moves
    .flatMap(({ occurrenceId, startsAt }) => {
      const row = rows.find((r) => r.id === occurrenceId);
      const from = records.get(occurrenceId)?.from;
      return row?.startsAt.getTime() === startsAt.getTime() && from
        ? [{ occurrenceId, from, to: row.startsAt }]
        : [];
    })
    .sort((a, b) => a.to.getTime() - b.to.getTime());
  if (moved.length === 0 || moved.length !== moves.length) return null;
  const seats = await prisma.appointmentParticipant.findMany({
    where: { appointmentId, ...seatHoldingParticipant(new Date()) },
    select: { userId: true },
  });
  const clashing = await clashingAttendees(
    prisma,
    appointmentId,
    seats.map((s) => s.userId),
    rows,
  );
  return { moved, attendeesWithClash: clashing.size };
}
