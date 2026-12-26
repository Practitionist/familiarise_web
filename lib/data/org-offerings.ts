/**
 * Where a webinar or class the organisation sells stands: its next session, how
 * full that group is, and whether anyone can still join. Pure, so the catalog
 * route and its tests read one rule.
 */
import { effectiveMaxParticipants } from "@/lib/events/capacity";

export interface OfferingGroup {
  status: string;
  maxParticipants: number | null;
  appointment: {
    occurrences: { startsAt: Date; endsAt: Date }[];
    _count: { participants: number };
  } | null;
}

export interface OfferingFacts {
  state: "on-sale" | "draft" | "over";
  /** Groups still to finish, each with its own dates. */
  groups: number;
  /** The soonest session still to come; null while no time is set. */
  nextAt: string | null;
  /** The first session of that group. */
  startsAt: string | null;
  seatsTaken: number;
  seats: number | null;
  /** Everyone holding a place in a group still to finish. */
  people: number;
}

const taken = (g: OfferingGroup) => g.appointment?._count.participants ?? 0;

export function offeringFacts(
  groups: OfferingGroup[],
  plan: { maxParticipants: number },
  now: Date,
): OfferingFacts {
  const next = (g: OfferingGroup) =>
    g.appointment?.occurrences.find((o) => o.endsAt > now) ?? null;
  const timeless = (g: OfferingGroup) =>
    (g.appointment?.occurrences.length ?? 0) === 0;
  const open = groups.filter(
    (g) => g.status === "SCHEDULED" && (timeless(g) || next(g) !== null),
  );
  const at = (g: OfferingGroup) => next(g)?.startsAt.getTime() ?? Infinity;
  const [soonest] = [...open].sort((a, b) => at(a) - at(b));
  const draft = groups.length === 0 || groups.some((g) => g.status === "DRAFT");
  let state: OfferingFacts["state"] = "over";
  if (soonest) state = "on-sale";
  else if (draft) state = "draft";
  return {
    state,
    groups: open.length,
    nextAt: (soonest && next(soonest)?.startsAt.toISOString()) ?? null,
    startsAt:
      soonest?.appointment?.occurrences[0]?.startsAt.toISOString() ?? null,
    seatsTaken: soonest ? taken(soonest) : 0,
    seats: effectiveMaxParticipants(soonest ?? {}, plan),
    people: open.reduce((sum, g) => sum + taken(g), 0),
  };
}
