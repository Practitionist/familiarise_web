/**
 * Where a webinar or class the organisation sells stands: whether anyone can
 * join it, its next session, and how full it is. Pure, and read from the same
 * sale rules checkout uses, so the list never promises what checkout refuses.
 */
import { isDeadOccurrence } from "@/lib/appointments/occurrences";
import { classMayBeFinished } from "@/lib/booking/class-completion";
import {
  classEnrolmentFrom,
  type EnrolmentSession,
} from "@/lib/booking/class-enrolment";
import { webinarSaleClosed } from "@/lib/booking/webinar-sale";
import { effectiveMaxParticipants } from "@/lib/events/capacity";

export interface OfferingSession extends EnrolmentSession {
  ordinal: number;
  startsAt: Date;
  endsAt: Date;
  isTentative: boolean;
}

export interface OfferingGroup {
  status: string;
  maxParticipants: number | null;
  /** A class's own; a webinar has none. */
  schedulingPeriodEndsAt?: Date | null;
  appointment: {
    /** Every session not deleted, cancelled ones too, soonest first. */
    occurrences: OfferingSession[];
    /** A class's live paid seats; a webinar reads none. */
    participants?: { sessionsSold: number[] }[];
    _count: { participants: number };
  } | null;
}

export interface OfferingFacts {
  /** `closed` and `untimed` still run, and nobody can join: too late, or not every session has a time. */
  state: "on-sale" | "untimed" | "closed" | "draft" | "over";
  /** Groups still to finish, each with its own dates. */
  groups: number;
  /** The soonest session still to come; null while no time is set. */
  nextAt: string | null;
  /** The first session of that group. */
  startsAt: string | null;
  /** Places in the group people can join, or in the soonest one when none can. */
  seatsTaken: number;
  seats: number | null;
  /** Everyone holding a place in a group still to finish. */
  people: number;
}

type Standing = "on-sale" | "untimed" | "closed" | "over";

const taken = (g: OfferingGroup) => g.appointment?._count.participants ?? 0;
const sessionsOf = (g: OfferingGroup) => g.appointment?.occurrences ?? [];
const liveOf = (g: OfferingGroup) =>
  sessionsOf(g).filter((s) => !isDeadOccurrence(s));

function factsFrom(
  groups: OfferingGroup[],
  plan: { maxParticipants: number },
  now: Date,
  standingOf: (g: OfferingGroup) => Standing,
): OfferingFacts {
  const next = (g: OfferingGroup) =>
    liveOf(g).find((s) => s.endsAt > now) ?? null;
  const at = (g: OfferingGroup) => next(g)?.startsAt.getTime() ?? Infinity;
  const unfinished = groups
    .filter((g) => g.status === "SCHEDULED")
    .map((group) => ({ group, standing: standingOf(group) }))
    .filter(({ standing }) => standing !== "over")
    .sort((a, b) => at(a.group) - at(b.group));
  const soonest = unfinished[0]?.group;
  const joinable = unfinished.find((g) => g.standing === "on-sale");
  const seated = joinable?.group ?? soonest;

  const stands = (standing: Standing) =>
    unfinished.some((g) => g.standing === standing);
  let state: OfferingFacts["state"] = "over";
  if (joinable) state = "on-sale";
  else if (stands("untimed")) state = "untimed";
  else if (stands("closed")) state = "closed";
  else if (groups.length === 0 || groups.some((g) => g.status === "DRAFT")) {
    state = "draft";
  }
  return {
    state,
    groups: unfinished.length,
    nextAt: (soonest && next(soonest)?.startsAt.toISOString()) ?? null,
    startsAt: (soonest && liveOf(soonest)[0]?.startsAt.toISOString()) ?? null,
    seatsTaken: seated ? taken(seated) : 0,
    seats: effectiveMaxParticipants(seated ?? {}, plan),
    people: unfinished.reduce((sum, g) => sum + taken(g.group), 0),
  };
}

export function webinarFacts(
  groups: OfferingGroup[],
  plan: { maxParticipants: number },
  now: Date,
): OfferingFacts {
  return factsFrom(groups, plan, now, (g) => {
    const live = liveOf(g);
    const [first] = live;
    if (!first) return "untimed";
    if (live.every((s) => s.endsAt <= now)) return "over";
    return webinarSaleClosed(first.startsAt, now) ? "closed" : "on-sale";
  });
}

export function classFacts(
  groups: OfferingGroup[],
  plan: {
    maxParticipants: number;
    pricePaise: number;
    totalSessions: number;
    lateJoinUntilSession: number | null;
  },
  now: Date,
): OfferingFacts {
  return factsFrom(groups, plan, now, (g) => {
    const sessions = sessionsOf(g);
    // A session counts once placed, or once the host answered for it.
    const accounted = new Set(
      sessions
        .filter(
          (s) => !s.isTentative && (!isDeadOccurrence(s) || s.hostCancelledAt),
        )
        .map((s) => s.ordinal),
    );
    const owed = sessions.some(
      (s) => (s.hostCancelledAt || s.voidedAt) && !s.seatsSettledAt,
    );
    if (
      accounted.size > 0 &&
      !owed &&
      liveOf(g).every((s) => s.endsAt <= now) &&
      classMayBeFinished(
        {
          schedulingPeriodEndsAt: g.schedulingPeriodEndsAt ?? null,
          seats: g.appointment?.participants ?? [],
          planSessions: plan.totalSessions,
          accountedRows: accounted.size,
        },
        now,
      )
    ) {
      return "over";
    }
    const { state } = classEnrolmentFrom({
      pricePaise: plan.pricePaise,
      N: plan.totalSessions,
      lateJoinUntilSession: plan.lateJoinUntilSession,
      sessions,
      now,
    });
    if (state === "open") return "on-sale";
    return state === "closed" ? "closed" : "untimed";
  });
}
