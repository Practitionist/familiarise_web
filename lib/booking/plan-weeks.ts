/** Every plan week of a sold mentorship and what it needs, for the allocate page's rail. */

import {
  holdsPlanWeek,
  isReschedulingOccurrence,
  lastInstantBefore,
  mentorshipEntitlement,
  planWeekNumber,
  planWeekStartsAt,
  type EntitlementOccurrence,
  type MentorshipEntitlementInput,
} from "@/lib/booking/entitlement";

export interface PlanWeek {
  /** 1-based: "Week 3". */
  number: number;
  startsAt: Date;
  /** The week's last moment, so its last day reads right; never past the plan end. */
  lastInstant: Date;
  /**
   * `open` is the one week the allocator places now; `attention` lost a session
   * no later week can hold, or has one waiting for a new time; `closed` asks nothing.
   */
  state: "filled" | "open" | "attention" | "later" | "closed";
  note: string;
}

/** Read-only over `mentorshipEntitlement`: it decides nothing the allocator does not. */
export function planWeeks(input: MentorshipEntitlementInput): PlanWeek[] {
  const { cycle, remaining, rescheduling, planEndsAt } =
    mentorshipEntitlement(input);
  const { capacity, count, ordinal, nextBatch } = cycle;
  const inWeek = (
    k: number,
    counts: (o: EntitlementOccurrence) => boolean,
  ): number =>
    input.occurrences.filter(
      (o) => counts(o) && planWeekNumber(input, new Date(o.startsAt)) === k + 1,
    ).length;
  const held = Array.from({ length: count }, (_, k) =>
    inWeek(k, holdsPlanWeek),
  );
  const released = held.map((_, k) => inWeek(k, isReschedulingOccurrence));

  // What the open and later weeks take, in order; the rest belongs to weeks gone by.
  const toPlace = held.map(() => 0);
  let left = remaining;
  const give = (k: number, room: number) => {
    toPlace[k] = Math.max(0, Math.min(room, left));
    left -= toPlace[k];
  };
  give(ordinal, nextBatch);
  for (let k = ordinal + 1; k < count; k += 1) give(k, capacity - held[k]);
  const ended = cycle.windowEnd <= cycle.windowStart;
  const lastPast = ended ? ordinal : ordinal - 1;
  for (let k = lastPast; k >= 0; k -= 1) give(k, capacity - held[k]);

  const read = (k: number): Pick<PlanWeek, "state" | "note"> => {
    if (released[k] > 0) {
      return {
        state: "attention",
        note: `${released[k]} ${released[k] === 1 ? "needs" : "need"} a new time`,
      };
    }
    if (toPlace[k] === 0) {
      if (held[k] === 0) return { state: "closed", note: "Nothing to place" };
      return {
        state: held[k] >= capacity ? "filled" : "closed",
        note: `${held[k]} placed`,
      };
    }
    if (k <= lastPast) {
      return { state: "attention", note: `${toPlace[k]} not placed` };
    }
    if (k > ordinal) return { state: "later", note: "Opens later" };
    // A released session is placed before anything new.
    if (rescheduling > 0) return { state: "later", note: "After the new time" };
    return {
      state: "open",
      note: `${held[k]} of ${held[k] + toPlace[k]} placed`,
    };
  };

  return held.map((_, k) => {
    const next = planWeekStartsAt(input, k + 1);
    return {
      number: k + 1,
      startsAt: planWeekStartsAt(input, k),
      lastInstant: lastInstantBefore(next < planEndsAt ? next : planEndsAt),
      ...read(k),
    };
  });
}
