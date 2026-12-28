/**
 * #1819 — one card per class batch, shared by the explore page, the checkout
 * header and the host's class list so all three agree. Pure; client-safe.
 */

import { formatInTimeZone } from "date-fns-tz";

import { eventCapacityFromCount } from "@/lib/events/capacity";
import {
  classEnrolmentFrom,
  type ClassEnrolment,
  type EnrolmentSession,
} from "./class-enrolment";

export type BatchPhase = "upcoming" | "running" | "completed" | "unscheduled";

export interface BatchCardPlan {
  pricePaise: number;
  totalSessions: number;
  sessionsPerWeek: number;
  maxParticipants: number;
  lateJoinUntilSession?: number | null;
}

export interface BatchCardClass {
  id: string;
  status: string;
  maxParticipants?: number | null;
  deletedAt?: Date | string | null;
  appointment?: {
    occurrences: (EnrolmentSession & { endsAt: Date | string })[];
    /** Seats taken, host excluded; the public payload never lists who holds them. */
    _count?: { participants: number };
  } | null;
}

export interface BatchCard {
  classId: string;
  phase: BatchPhase;
  /** The first live session's start, or null before scheduling. */
  startsAt: Date | null;
  endsAt: Date | null;
  /** The next live session still to start, or null when none is left. */
  nextSessionAt: Date | null;
  /** "Starts Mon 28 Sep · Mondays". */
  label: string;
  /** The batch's own limit, or the plan's when it sets none. */
  seats: number;
  seatsLeft: number;
  isFull: boolean;
  enrolment: ClassEnrolment;
  /** Open for enrolment, not full, and not a draft or cancelled batch. */
  canEnrol: boolean;
  /** Published with a session still to get its time: "Dates to be announced", and nothing to buy. */
  awaitsDates: boolean;
  /** For a card that cannot be joined: when the next joinable batch starts. */
  nextBatchStartsAt: Date | null;
}

const SELLABLE = new Set(["SCHEDULED"]);
const GONE = new Set(["CANCELLED", "RESCHEDULED"]);

/** "30 max", or "1 to 30 by batch" when the batches' own limits differ. */
export function batchSeatsLabel(
  cards: readonly Pick<BatchCard, "seats">[],
  planSeats: number,
): string {
  const limits = cards.length > 0 ? cards.map((c) => c.seats) : [planSeats];
  const [least, most] = [Math.min(...limits), Math.max(...limits)];
  return least === most ? `${most} max` : `${least} to ${most} by batch`;
}

/** "Mondays", "Mondays and Thursdays", or "Varies" when the days drift. */
function weekdayPattern(starts: Date[], perWeek: number, tz: string) {
  const days = new Map<number, string>();
  for (const d of starts) {
    days.set(
      Number(formatInTimeZone(d, tz, "i")),
      `${formatInTimeZone(d, tz, "EEEE")}s`,
    );
  }
  if (days.size === 0 || days.size > Math.max(perWeek, 1)) return "Varies";
  const names = [...days.entries()]
    .sort((a, b) => a[0] - b[0])
    .map((e) => e[1]);
  return names.length === 1
    ? names[0]
    : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

function seatsFor(cls: BatchCardClass, plan: BatchCardPlan) {
  const cap = eventCapacityFromCount({
    instance: cls,
    plan,
    taken: cls.appointment?._count?.participants ?? 0,
  });
  return { seats: cap.max, seatsLeft: cap.remaining, isFull: cap.isFull };
}

function phaseOf(
  cls: BatchCardClass,
  start: Date | null,
  end: Date | null,
  now: Date,
): BatchPhase {
  if (!start || !end) return "unscheduled";
  if (cls.status === "COMPLETED" || end <= now) return "completed";
  return start <= now ? "running" : "upcoming";
}

function labelOf(
  phase: BatchPhase,
  start: Date | null,
  pattern: string,
  tz: string,
) {
  if (!start) return "Dates to be announced";
  const day = formatInTimeZone(start, tz, "EEE d MMM");
  if (phase === "upcoming") return `Starts ${day} · ${pattern}`;
  if (phase === "running") return `Started ${day} · ${pattern}`;
  return `Ran from ${day} · ${pattern}`;
}

/** Running and upcoming batches by first session, then unscheduled, then
 *  completed (latest first); cancelled and deleted batches are left out. */
export function deriveBatchCards(
  plan: BatchCardPlan,
  classes: BatchCardClass[],
  now: Date,
  opts: { timeZone?: string } = {},
): BatchCard[] {
  const tz = opts.timeZone ?? "UTC";
  const cards = classes
    .filter((c) => c.status !== "CANCELLED" && !c.deletedAt)
    .map((cls): BatchCard => {
      const sessions = (cls.appointment?.occurrences ?? []).filter(
        (o) => !o.deletedAt && !GONE.has(o.completionStatus),
      );
      const starts = sessions
        .map((o) => new Date(o.startsAt))
        .sort((a, b) => +a - +b);
      const ends = sessions
        .map((o) => new Date(o.endsAt))
        .sort((a, b) => +a - +b);
      const startsAt = starts[0] ?? null;
      const endsAt = ends.at(-1) ?? null;
      const phase = phaseOf(cls, startsAt, endsAt, now);
      const enrolment = classEnrolmentFrom({
        pricePaise: plan.pricePaise,
        N: plan.totalSessions,
        lateJoinUntilSession: plan.lateJoinUntilSession,
        sessions: cls.appointment?.occurrences ?? [],
        now,
      });
      const seats = seatsFor(cls, plan);
      return {
        classId: cls.id,
        phase,
        startsAt,
        endsAt,
        nextSessionAt: starts.find((start) => start > now) ?? null,
        label: labelOf(
          phase,
          startsAt,
          weekdayPattern(starts, plan.sessionsPerWeek, tz),
          tz,
        ),
        ...seats,
        enrolment,
        canEnrol:
          enrolment.state === "open" &&
          !seats.isFull &&
          SELLABLE.has(cls.status) &&
          (phase === "upcoming" || phase === "running"),
        awaitsDates:
          enrolment.state === "unscheduled" && SELLABLE.has(cls.status),
        nextBatchStartsAt: null,
      };
    });
  const rank: Record<BatchPhase, number> = {
    running: 0,
    upcoming: 0,
    unscheduled: 1,
    completed: 2,
  };
  cards.sort((a, b) => {
    if (rank[a.phase] !== rank[b.phase]) return rank[a.phase] - rank[b.phase];
    const dir = a.phase === "completed" ? -1 : 1;
    return dir * ((a.startsAt?.getTime() ?? 0) - (b.startsAt?.getTime() ?? 0));
  });
  for (const card of cards) {
    if (card.canEnrol) continue;
    card.nextBatchStartsAt =
      cards.find(
        (c) =>
          c.canEnrol &&
          c.phase === "upcoming" &&
          c.startsAt &&
          (!card.startsAt || c.startsAt > card.startsAt),
      )?.startsAt ?? null;
  }
  return cards;
}
