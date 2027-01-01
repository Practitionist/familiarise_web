/**
 * Mentorship entitlement — the ONE counter every surface reads.
 *
 * A mentorship plan is an entitlement plus a fixed end: `sessionsTotal` is
 * snapshotted at purchase and everything else is derived here from the
 * wrapper's live occurrences. The rolling cycle is the only weekly counter;
 * the allocator only ever accepts `nextBatch`, inside a half-open cycle
 * window that never reaches past the plan end.
 *
 * Prisma-free on purpose — client components import it.
 */
import { formatDateLabel, formatDateRangeLabel } from "@/lib/time/display";
import {
  calendarDayOf,
  cellInstant,
  dayStartInstant,
} from "@/lib/time/grid-zone";
import { formatInViewerZone } from "@/lib/time/viewer-zone";

/** Plans are paced in plan weeks; `sessionsPerWeek` is a whole number ≥ 1 at every door. */
export type CycleUnit = "week";

export interface EntitlementOccurrence {
  /** Present where a caller must name rows (a reschedule's released ones). */
  id?: string;
  startsAt: Date | string;
  endsAt: Date | string;
  completionStatus: string | null;
  isTentative?: boolean | null;
  deletedAt?: Date | string | null;
}

export interface EntitlementPlanShape {
  sessionsPerWeek: number;
  durationInMonths: number;
}

export interface MentorshipEntitlementInput extends EntitlementPlanShape {
  /** Sessions sold at purchase. */
  sessionsTotal: number;
  /** Sessions a support partial refund removed; never schedulable. */
  sessionsRefunded: number;
  occurrences: EntitlementOccurrence[];
  schedulingPeriodStartsAt: Date | string;
  schedulingTimezone: string;
  /** The stored plan end; null falls back to `planEndOf` from the start. */
  planEndsAt?: Date | string | null;
  now?: Date;
}

export interface MentorshipCycle {
  unit: CycleUnit;
  /** Sessions one full cycle holds. */
  capacity: number;
  /** Plan weeks (calendar weeks from the plan start) up to the plan end. */
  count: number;
  /** Zero-based plan week being filled: this week, or next week once this one is full. */
  ordinal: number;
  /** Sessions held in that plan week (completed or scheduled there). */
  filled: number;
  /** Sessions held in the plan week before it. */
  previousFilled: number;
  /** Sessions the allocator may place now; 0 once the plan has ended. */
  nextBatch: number;
  windowStart: Date;
  /** Exclusive: a session may end exactly here. */
  windowEnd: Date;
}

export interface MentorshipEntitlement {
  /** Schedulable sessions: sold less those a support refund removed. */
  total: number;
  completed: number;
  scheduled: number;
  rescheduling: number;
  held: number;
  remaining: number;
  /** Exclusive plan end; nothing is placed at or after it. */
  planEndsAt: Date;
  cycle: MentorshipCycle;
}

const COMPLETED_STATUSES = new Set(["COMPLETED", "UNVERIFIED"]);

/** The fields that decide whether a session counts, whenever it is. */
type OccurrenceState = Partial<
  Pick<EntitlementOccurrence, "completionStatus" | "isTentative" | "deletedAt">
>;

/** Twin of `isDeadOccurrence` (lib/appointments/occurrences.ts), kept
 * Prisma-free: a tombstone or a released/cancelled status counts nothing. */
function isLiveOccurrence(o: OccurrenceState): boolean {
  if (o.deletedAt) return false;
  return (
    o.completionStatus !== "CANCELLED" && o.completionStatus !== "RESCHEDULED"
  );
}

/** Released for reschedule (tentative RESCHEDULED occurrence awaiting replacement). */
export function isReschedulingOccurrence(o: EntitlementOccurrence): boolean {
  if (o.deletedAt) return false;
  return Boolean(o.isTentative) && o.completionStatus === "RESCHEDULED";
}

/** Used for the entitlement: COMPLETED, or UNVERIFIED (past, parked for a human). */
export function isCompletedOccurrence(o: {
  completionStatus?: string | null;
}): boolean {
  return !!o.completionStatus && COMPLETED_STATUSES.has(o.completionStatus);
}

/** Delivered for money: COMPLETED only; an UNVERIFIED session dates nothing until a person rules. */
export function isVerifiedDelivery(o: {
  completionStatus?: string | null;
  deletedAt?: Date | string | null;
}): boolean {
  return !o.deletedAt && o.completionStatus === "COMPLETED";
}
const isCompleted = isCompletedOccurrence;

function isScheduled(o: OccurrenceState): boolean {
  return (o.completionStatus ?? "SCHEDULED") === "SCHEDULED" && !o.isTentative;
}

/** Takes up one of its plan week's sessions: live, and scheduled or done. */
export function holdsPlanWeek(o: OccurrenceState): boolean {
  return isLiveOccurrence(o) && (isCompleted(o) || isScheduled(o));
}

const toDate = (d: Date | string): Date =>
  d instanceof Date ? d : new Date(d);

/** Sessions one plan week holds; a legacy zero cadence still paces at one a week. */
function cycleCapacity(plan: EntitlementPlanShape): number {
  return Math.max(1, plan.sessionsPerWeek);
}

/** The calendar day that holds `instant` in `tz`, as a local-noon Date (only
 * its fields are read); an unreadable instant names no day. */
function zoneDayOf(instant: Date, tz: string): Date {
  return Number.isFinite(instant.getTime())
    ? calendarDayOf(instant, tz)
    : new Date(Number.NaN);
}

/** The first instant of zone-day `day` + `days`; a midnight the clocks skip is the transition. */
function zoneDayStart(day: Date, days: number, tz: string): Date {
  return dayStartInstant(
    new Date(day.getFullYear(), day.getMonth(), day.getDate() + days, 12),
    tz,
  );
}

/** Exclusive end of the plan week that starts on `start`'s zone-day: the
 * first instant after its seventh zone-day. */
function cycleEnd(start: Date, tz: string): Date {
  return zoneDayStart(zoneDayOf(start, tz), 7, tz);
}

/** The last instant inside a half-open window ending at `end`, for labels. */
export function lastInstantBefore(end: Date): Date {
  return new Date(end.getTime() - 1);
}

type WallDate = { y: number; m: number; d: number };

/**
 * `start` moved to another calendar date at the same wall time in `tz`. A
 * time the clocks skip there moves forward by the gap, so the plan is never
 * shortened; a repeated time means its first occurrence.
 */
function shiftWallDate(
  start: Date,
  tz: string,
  shift: (from: WallDate) => WallDate,
): Date {
  // An unreadable start has no end; callers treat an invalid Date as "open".
  if (!Number.isFinite(start.getTime())) return new Date(Number.NaN);
  const wall = formatInViewerZone(start, tz, "yyyy-MM-dd HH mm ss SSS");
  const [y, m, d] = wall.slice(0, 10).split("-").map(Number);
  const [hour, minute, second, ms] = wall.slice(11).split(" ").map(Number);
  const to = shift({ y, m, d });
  const atMinute = cellInstant(
    new Date(to.y, to.m - 1, to.d, 12),
    hour,
    minute,
    tz,
  );
  return new Date(atMinute.getTime() + second * 1000 + ms);
}

/** Fixed plan end: `start` plus `months` on the expert's wall clock,
 * clamped to the month's last day (Jan 31 + 1 → Feb 28/29), exclusive. */
export function planEndOf(start: Date, months: number, tz: string): Date {
  return shiftWallDate(start, tz, ({ y, m, d }) => {
    const monthIndex = m - 1 + Math.max(1, Math.trunc(months));
    const year = y + Math.floor(monthIndex / 12);
    const month = (monthIndex % 12) + 1;
    const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
    return { y: year, m: month, d: Math.min(d, lastDay) };
  });
}

/**
 * Weeks-plan end: the zone midnight that closes plan week `weeks - 1`, i.e. the
 * start of zone-day `day0 + 7 × weeks` where day0 is the purchase's zone-day.
 * Plan weeks are whole zone-days from day0, so ending on that midnight leaves no
 * sub-day stub week after the last one. Exclusive; a midnight the clocks skip
 * resolves to the first minute of that day.
 */
export function weeksPlanEndOf(start: Date, weeks: number, tz: string): Date {
  if (!Number.isFinite(start.getTime())) return new Date(Number.NaN);
  const [y, m, d] = formatInViewerZone(start, tz, "yyyy-MM-dd")
    .split("-")
    .map(Number);
  // A local-noon date names the calendar day; dayStartInstant reads its fields.
  return dayStartInstant(
    new Date(y, m - 1, d + 7 * Math.max(1, Math.trunc(weeks)), 12),
    tz,
  );
}

export interface PlanEndShape {
  planEndsAt: Date | string | null;
  schedulingPeriodStartsAt: Date | string;
  schedulingTimezone: string;
  mentorshipPlan: { durationInMonths: number };
}

/** The one plan-end reader for sweeps, admin, documents, incidents and
 * renewals: the stored end, else start + durationInMonths. Every weeks-plan
 * row stamps its end at purchase, so the fallback only sees months plans. */
export function mentorshipPlanEnd(sub: PlanEndShape): Date {
  if (sub.planEndsAt) return toDate(sub.planEndsAt);
  return planEndOf(
    toDate(sub.schedulingPeriodStartsAt),
    sub.mentorshipPlan.durationInMonths,
    sub.schedulingTimezone,
  );
}

export function mentorshipIsOver(sub: PlanEndShape, now: Date): boolean {
  return now.getTime() >= mentorshipPlanEnd(sub).getTime();
}

/**
 * The plan's cycles as money tranches (#1766): `count` tranches of
 * `capacity` sessions, the last one possibly short. `capacityOf(k)` is what
 * tranche `k` holds; tranche `k` has matured once `completed` covers it, or
 * once every session of the plan is delivered.
 */
export interface MentorshipTranches {
  capacity: number;
  count: number;
  total: number;
  capacityOf: (k: number) => number;
}

export function mentorshipTranches(
  plan: EntitlementPlanShape,
  sessionsTotal: number,
): MentorshipTranches {
  const total = Math.max(0, sessionsTotal);
  const capacity = cycleCapacity(plan);
  const count = Math.max(1, Math.ceil(total / capacity));
  return {
    capacity,
    count,
    total,
    capacityOf: (k) =>
      k === count - 1 ? total - (count - 1) * capacity : capacity,
  };
}

/** Highest tranche ordinal delivered in full, or -1 when none is yet. */
export function maturedTrancheOrdinal(
  tranches: MentorshipTranches,
  completed: number,
): number {
  if (tranches.total > 0 && completed >= tranches.total)
    return tranches.count - 1;
  return Math.min(
    Math.floor(completed / tranches.capacity) - 1,
    tranches.count - 1,
  );
}

/** Sessions an N-month plan holds: sessionsPerWeek × months × 4. */
export function planTotalSessions(plan: EntitlementPlanShape): number {
  return plan.sessionsPerWeek * plan.durationInMonths * 4;
}

export interface MentorshipPlanLength {
  durationInMonths: number;
  /** Null for a months plan. */
  durationInWeeks: number | null;
}

/** A plan's length in weeks: the weeks picker's value, else months × 4. */
export function planWeeksOf(plan: MentorshipPlanLength): number {
  return plan.durationInWeeks ?? plan.durationInMonths * 4;
}

/** The months label a weeks plan derives (26 weeks → 6), at least 1. */
export function monthsForWeeks(weeks: number): number {
  return Math.max(1, Math.round((weeks * 7) / (365.25 / 12)));
}

/** "26 weeks · 78 sessions" for a weeks plan; "6 months · 72 sessions" otherwise. */
export function planLengthLabel(
  plan: MentorshipPlanLength & { sessionsPerWeek: number },
): string {
  const sessions = planWeeksOf(plan) * plan.sessionsPerWeek;
  const unit = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
  const length =
    plan.durationInWeeks !== null
      ? unit(plan.durationInWeeks, "week")
      : unit(plan.durationInMonths, "month");
  return `${length} · ${unit(sessions, "session")}`;
}

export interface PurchasePlanShape extends MentorshipPlanLength {
  sessionsPerWeek: number;
  sessionDurationInHours: number;
}

/** Hours a plan includes: sessions × the length of one; derived, never stored. */
export function planTotalHours(plan: {
  totalSessions: number;
  sessionDurationInHours: number;
}): number {
  return plan.totalSessions * plan.sessionDurationInHours;
}

/**
 * The derived columns a plan row stores: a weeks plan derives its months
 * label, and both store sessions = weeks × sessions a week.
 */
export function mentorshipPlanTotals(plan: PurchasePlanShape): {
  durationInMonths: number;
  totalSessions: number;
} {
  const durationInMonths =
    plan.durationInWeeks !== null
      ? monthsForWeeks(plan.durationInWeeks)
      : plan.durationInMonths;
  const totalSessions = planWeeksOf(plan) * plan.sessionsPerWeek;
  return { durationInMonths, totalSessions };
}

/**
 * The terms a purchase freezes onto the mentorship: the weekly cap, the
 * session length, the sessions sold and the fixed plan end.
 */
export function purchaseTermsOf(
  plan: PurchasePlanShape,
  start: Date,
  tz: string,
): {
  sessionsPerWeek: number;
  sessionMinutes: number;
  sessionsTotal: number;
  planEndsAt: Date;
} {
  return {
    sessionsPerWeek: plan.sessionsPerWeek,
    sessionMinutes: Math.round(plan.sessionDurationInHours * 60),
    sessionsTotal: planWeeksOf(plan) * plan.sessionsPerWeek,
    planEndsAt:
      plan.durationInWeeks !== null
        ? weeksPlanEndOf(start, plan.durationInWeeks, tz)
        : planEndOf(start, plan.durationInMonths, tz),
  };
}

/** One spelling of a plan's terms, for telling one attempt from another. */
export function planTermsKey(plan: PurchasePlanShape): string {
  return [
    plan.sessionsPerWeek,
    plan.sessionDurationInHours,
    plan.durationInMonths,
    plan.durationInWeeks,
  ].join("/");
}

/** The terms a purchase freezes, as a plan already held stores them. */
type HeldTerms = {
  [K in keyof ReturnType<typeof purchaseTermsOf>]:
    ReturnType<typeof purchaseTermsOf>[K] | null;
};

export function sameTerms(a: HeldTerms, b: HeldTerms): boolean {
  return (
    a.sessionsPerWeek === b.sessionsPerWeek &&
    a.sessionMinutes === b.sessionMinutes &&
    a.sessionsTotal === b.sessionsTotal &&
    a.planEndsAt?.getTime() === b.planEndsAt?.getTime()
  );
}

/**
 * A sold plan's end once it starts on `start` instead: its own length, which the offering's edits never change. That
 * length is read back from the dates it was sold with, a whole number of weeks or of months.
 */
export function soldPlanEndFrom(
  sold: {
    sessionsPerWeek: number | null;
    sessionsTotal: number | null;
    planEndsAt: Date | null;
    schedulingPeriodStartsAt: Date;
    schedulingTimezone: string;
    mentorshipPlan: MentorshipPlanLength & {
      sessionsPerWeek: number;
      totalSessions: number;
    };
  },
  start: Date,
): Date {
  const { mentorshipPlan: offering, schedulingTimezone: tz } = sold;
  const endFrom = (from: Date, length: MentorshipPlanLength) =>
    length.durationInWeeks !== null
      ? weeksPlanEndOf(from, length.durationInWeeks, tz)
      : planEndOf(from, length.durationInMonths, tz);
  const weeks = Math.round(
    sessionsTotalOf(sold) / Math.max(1, soldSessionsPerWeek(sold)),
  );
  const soldEnd = mentorshipPlanEnd(sold).getTime();
  const soldStart = sold.schedulingPeriodStartsAt;
  const length = [
    offering,
    ...(weeks % 4 === 0
      ? [{ durationInMonths: weeks / 4, durationInWeeks: null }]
      : []),
    { durationInMonths: offering.durationInMonths, durationInWeeks: weeks },
  ].find((of) => endFrom(soldStart, of).getTime() === soldEnd);
  return length
    ? endFrom(start, length)
    : new Date(soldEnd + start.getTime() - soldStart.getTime());
}

/** Whether a plan held since `schedulingPeriodStartsAt` was frozen on the terms its offering has now. */
export function heldOnCurrentTerms(
  held: HeldTerms & {
    schedulingPeriodStartsAt: Date;
    schedulingTimezone: string;
  },
  plan: PurchasePlanShape,
): boolean {
  return sameTerms(
    held,
    purchaseTermsOf(
      plan,
      held.schedulingPeriodStartsAt,
      held.schedulingTimezone,
    ),
  );
}

/**
 * Sessions a sold plan can still hold, for display reads: sold (frozen, else
 * the plan's) less what a support refund removed; null when neither is known.
 */
export function schedulableSessionsOf(sub: {
  sessionsTotal?: number | null;
  sessionsRefunded?: number | null;
  mentorshipPlan?: { totalSessions?: number | null } | null;
}): number | null {
  const sold = sub.sessionsTotal ?? sub.mentorshipPlan?.totalSessions ?? null;
  return sold === null ? null : Math.max(0, sold - (sub.sessionsRefunded ?? 0));
}

/** A session count's share of a plan payment, in paise: floor(A × k / T). */
export function sessionShareOf(
  amountPaise: number,
  sessions: number,
  sessionsTotal: number,
): number {
  if (sessionsTotal <= 0 || sessions <= 0) return 0;
  return Math.floor(
    (amountPaise * Math.min(sessions, sessionsTotal)) / sessionsTotal,
  );
}

/** "3 active clients keep their current terms. …" or null with none. */
export function activeClientsNotice(count: number): string | null {
  if (count <= 0) return null;
  const clients =
    count === 1 ? "1 active client keeps" : `${count} active clients keep`;
  return `${clients} their current terms. Changes apply to new buyers only.`;
}

/** The weekly cap a sold mentorship runs on: frozen at purchase, else the plan's. */
export function soldSessionsPerWeek(sub: {
  sessionsPerWeek: number | null;
  mentorshipPlan: { sessionsPerWeek: number };
}): number {
  return sub.sessionsPerWeek ?? sub.mentorshipPlan.sessionsPerWeek;
}

/** The session length a sold mentorship runs on, in minutes. */
export function soldSessionMinutes(sub: {
  sessionMinutes: number | null;
  mentorshipPlan: { sessionDurationInHours: number };
}): number {
  return (
    sub.sessionMinutes ??
    Math.round(sub.mentorshipPlan.sessionDurationInHours * 60)
  );
}

export interface SoldTermsShape {
  sessionsTotal: number | null;
  sessionsPerWeek: number | null;
  sessionsRefunded: number;
  mentorshipPlan: {
    totalSessions: number;
    sessionsPerWeek: number;
    durationInMonths: number;
  };
}

/** The entitlement terms of a sold mentorship, frozen columns first. */
export function soldTermsOf(
  sub: SoldTermsShape,
): Pick<
  MentorshipEntitlementInput,
  "sessionsTotal" | "sessionsRefunded" | "sessionsPerWeek" | "durationInMonths"
> {
  return {
    sessionsTotal: sessionsTotalOf(sub),
    sessionsRefunded: sub.sessionsRefunded,
    sessionsPerWeek: soldSessionsPerWeek(sub),
    durationInMonths: sub.mentorshipPlan.durationInMonths,
  };
}

/** The scheduling window checkout persists: the FIRST cycle only. */
export function firstCycleWindow(
  plan: EntitlementPlanShape,
  start: Date,
  tz: string,
): { start: Date; end: Date } {
  return { start, end: cycleEnd(start, tz) };
}

/** The frozen entitlement, or the plan's total for a pre-#1766 row. */
export function sessionsTotalOf(sub: {
  sessionsTotal: number | null;
  mentorshipPlan: { totalSessions: number };
}): number {
  return sub.sessionsTotal ?? sub.mentorshipPlan.totalSessions;
}

/**
 * The start of plan week `k`: the first instant of the plan's first zone-day
 * plus k weeks. Plan weeks are fixed calendar weeks anchored on the plan
 * start, never a window that floats with delivery.
 */
function planCycleStart(day0: Date, k: number, tz: string): Date {
  return zoneDayStart(day0, 7 * k, tz);
}

/** Zero-based plan week holding `instant` (negative before the plan starts). */
function planCycleIndex(day0: Date, instant: Date, tz: string): number {
  const day = zoneDayOf(instant, tz);
  const days = Math.round(
    (Date.UTC(day.getFullYear(), day.getMonth(), day.getDate()) -
      Date.UTC(day0.getFullYear(), day0.getMonth(), day0.getDate())) /
      86_400_000,
  );
  return Math.floor(days / 7);
}

/** The 1-based plan week (or month) `instant` falls in, for "Week N of W". */
export function planWeekNumber(
  input: Pick<
    MentorshipEntitlementInput,
    | "sessionsPerWeek"
    | "durationInMonths"
    | "schedulingPeriodStartsAt"
    | "schedulingTimezone"
  >,
  instant: Date,
): number {
  const tz = input.schedulingTimezone;
  const day0 = zoneDayOf(toDate(input.schedulingPeriodStartsAt), tz);
  return Math.max(0, planCycleIndex(day0, instant, tz)) + 1;
}

/** The first instant of the day a plan starts on. */
export function planFirstDay(
  sub: Pick<PlanEndShape, "schedulingPeriodStartsAt" | "schedulingTimezone">,
): Date {
  const tz = sub.schedulingTimezone;
  return zoneDayStart(
    zoneDayOf(toDate(sub.schedulingPeriodStartsAt), tz),
    0,
    tz,
  );
}

/** When plan week (or month) `k` (zero-based) starts: the first instant of its first zone-day. */
export function planWeekStartsAt(
  input: Pick<
    MentorshipEntitlementInput,
    | "sessionsPerWeek"
    | "durationInMonths"
    | "schedulingPeriodStartsAt"
    | "schedulingTimezone"
  >,
  k: number,
): Date {
  const tz = input.schedulingTimezone;
  const day0 = zoneDayOf(toDate(input.schedulingPeriodStartsAt), tz);
  return planCycleStart(day0, k, tz);
}

export function mentorshipEntitlement(
  input: MentorshipEntitlementInput,
): MentorshipEntitlement {
  const total = Math.max(0, input.sessionsTotal - input.sessionsRefunded);
  const live = input.occurrences.filter(isLiveOccurrence);
  const completed = live.filter(isCompleted).length;
  const scheduled = live.filter(isScheduled).length;
  const rescheduling = input.occurrences.filter(
    isReschedulingOccurrence,
  ).length;
  const held = completed + scheduled;
  const remaining = Math.max(0, total - held);

  const tz = input.schedulingTimezone;
  const unit: CycleUnit = "week";
  const capacity = cycleCapacity(input);
  const now = input.now ?? new Date();
  const planStart = toDate(input.schedulingPeriodStartsAt);
  const planEndsAt = mentorshipPlanEnd({
    planEndsAt: input.planEndsAt ?? null,
    schedulingPeriodStartsAt: input.schedulingPeriodStartsAt,
    schedulingTimezone: tz,
    mentorshipPlan: { durationInMonths: input.durationInMonths },
  });
  const planEndMs = planEndsAt.getTime();

  // Fixed plan cycles from the plan start's zone-day: week k is
  // [day0 + 7k, day0 + 7k + 7). A start that cannot be read is one open cycle.
  const startOk = Number.isFinite(planStart.getTime());
  const day0 = zoneDayOf(startOk ? planStart : now, tz);
  const indexOf = (instant: Date) => planCycleIndex(day0, instant, tz);
  const startOf = (k: number) => planCycleStart(day0, k, tz);
  const count = Number.isFinite(planEndMs)
    ? Math.max(1, indexOf(new Date(planEndMs - 1)) + 1)
    : Math.max(1, Math.ceil(total / capacity));
  const heldIn = (k: number) =>
    live.filter((o) => holdsPlanWeek(o) && indexOf(toDate(o.startsAt)) === k)
      .length;

  // The current plan week, and the next one once it is full: an expert
  // may schedule a week ahead, never further, and never pack two weeks into one.
  const current = Math.min(Math.max(0, indexOf(now)), count - 1);
  const candidates = [current, current + 1].filter((k) => k < count);
  const ordinal =
    candidates.find((k) => heldIn(k) < capacity) ??
    candidates[candidates.length - 1];
  const filled = heldIn(ordinal);

  const windowStart = new Date(
    Math.max(
      startOf(ordinal).getTime(),
      startOk ? planStart.getTime() : 0,
      now.getTime(),
    ),
  );
  const windowEnd = new Date(
    Math.min(
      startOf(ordinal + 1).getTime(),
      Number.isFinite(planEndMs) ? planEndMs : Infinity,
    ),
  );
  const nextBatch =
    windowEnd > windowStart
      ? Math.max(0, Math.min(capacity - filled, remaining))
      : 0;

  return {
    total,
    completed,
    scheduled,
    rescheduling,
    held,
    remaining,
    planEndsAt,
    cycle: {
      unit,
      capacity,
      count,
      ordinal,
      filled,
      previousFilled: heldIn(ordinal - 1),
      nextBatch,
      windowStart,
      windowEnd,
    },
  };
}

/**
 * Sessions the allocate page places now: the open plan week's batch, and none
 * while a released session waits for its new time (that page then re-places it).
 */
export function placeableNow(entitlement: MentorshipEntitlement): number {
  return entitlement.rescheduling > 0 ? 0 : entitlement.cycle.nextBatch;
}

/**
 * The window a mentorship reschedule may target: the allocator's own window
 * (the auto-confirm runs it), computed with the sessions being moved released.
 * The picker clamps to it, so a pick the server would drop is never offered.
 */
export function rescheduleWindow(
  input: MentorshipEntitlementInput,
  releasingIds: readonly string[],
): { start: Date; end: Date } {
  const releasing = new Set(releasingIds);
  const { cycle } = mentorshipEntitlement({
    ...input,
    occurrences: input.occurrences.map((o) =>
      o.id && releasing.has(o.id)
        ? { ...o, completionStatus: "RESCHEDULED", isTentative: true }
        : o,
    ),
  });
  return { start: cycle.windowStart, end: cycle.windowEnd };
}

/**
 * The allocate-page footer and the Home row read one short sentence:
 * "Week 3 of 26 · pick 3 for 16 – 22 Mar · 6 of 72 booked" while the open
 * week has room, "Week 4 of 26 is set · next opens 23 Mar · 9 of 72 booked"
 * once this week and the next are full (week 5 opens when week 4 starts), "All 72 sessions booked" at the end,
 * and "Plan ended on 31 May" once the plan end has passed with sessions unplaced.
 */
export function mentorshipCycleHeading(
  entitlement: MentorshipEntitlement,
  opts: { zone?: string; locale?: string } = {},
): string {
  const { nextBatch, windowStart, windowEnd, ordinal, count } =
    entitlement.cycle;
  const { held, total, remaining, rescheduling } = entitlement;
  const booked = `${held} of ${total} booked`;
  const targetBatch = rescheduling > 0 ? rescheduling : nextBatch;
  const lastDay = lastInstantBefore(windowEnd);
  const which = `Week ${ordinal + 1} of ${count}`;
  if (remaining === 0 && targetBatch === 0)
    return `All ${total} sessions booked`;
  if (windowEnd <= windowStart)
    return `Plan ended on ${formatDateLabel(lastDay, opts)} · ${booked}`;
  if (targetBatch === 0) {
    // The plan's last week has no week after it to open.
    const opens =
      ordinal + 1 < count
        ? ` · next opens ${formatDateLabel(windowStart, opts)}`
        : "";
    return `${which} is set${opens} · ${booked}`;
  }
  const window = formatDateRangeLabel(windowStart, lastDay, opts);
  return `${which} · pick ${targetBatch} for ${window} · ${booked}`;
}
