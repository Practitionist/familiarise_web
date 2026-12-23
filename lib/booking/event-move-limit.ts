/**
 * How often a host may move a whole sold webinar or class series: twice, then it is cancelled instead. A move is
 * counted by its history rows, which share one instant; `SOLD_MOVE_REASON` marks the ones that count.
 */
import type { Tx } from "@/lib/prisma";
import { BookingRuleError } from "./booking-rule-error";
import { PAID_PARTICIPANT_STATUSES } from "./participants";

export const SOLD_EVENT_MOVES = 2;

/** The history reason of a session moved in place while nobody had bought; it keeps its status, so the row needs words. */
export const RETIMED_REASON = "Moved to a new time";
/** The same with a seat sold. Moves from before the limit carry the other words, so they never count. */
export const SOLD_MOVE_REASON = "Moved to a new time with seats sold";

const INSTEAD = {
  webinar: "Cancel it instead, and everyone is refunded in full.",
  class:
    "Cancel it instead, and learners are refunded for the sessions not held yet.",
} as const;

type EventReads = Pick<Tx, "appointmentParticipant" | "bookingStatusHistory">;

async function isSold(db: EventReads, appointmentId: string): Promise<boolean> {
  const seats = await db.appointmentParticipant.count({
    where: {
      appointmentId,
      role: "LEARNER",
      status: { in: PAID_PARTICIPANT_STATUSES },
    },
  });
  return seats > 0;
}

/** How many more times this event may move as a whole; one nobody holds a seat on has them all. */
export async function eventMovesLeft(
  db: EventReads,
  appointmentId: string,
): Promise<number> {
  if (!(await isSold(db, appointmentId))) return SOLD_EVENT_MOVES;
  const rows = await db.bookingStatusHistory.findMany({
    where: { appointmentId, entity: "OCCURRENCE", reason: SOLD_MOVE_REASON },
    select: { createdAt: true },
    distinct: ["createdAt"],
  });
  const moves = new Set(rows.map((row) => row.createdAt.getTime()));
  return Math.max(0, SOLD_EVENT_MOVES - moves.size);
}

/** Refuses a sold event's third move, else answers the reason this move's history rows carry. Called after the plan lock. */
export async function claimEventMove(
  tx: EventReads,
  kind: "webinar" | "class",
  appointmentId: string,
): Promise<string> {
  if ((await eventMovesLeft(tx, appointmentId)) === 0) {
    throw new BookingRuleError(
      "MOVE_LIMIT_REACHED",
      `This ${kind} was already moved twice, the most a sold ${kind} can move. ${INSTEAD[kind]}`,
    );
  }
  return (await isSold(tx, appointmentId)) ? SOLD_MOVE_REASON : RETIMED_REASON;
}
