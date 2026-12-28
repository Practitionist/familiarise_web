/**
 * Can a plan's cadence actually be delivered from the expert's published hours?
 *
 * The allocator only discovers an impossible plan after money moved (409/400
 * `SLOT_SHORTAGE`, `NO_AVAILABILITY`). This module answers the same question up
 * front, from the same inputs the allocator reads: published weekly or custom
 * rows projected in their own zone, minus the time already held, on the UTC
 * half-hour lattice, one session per start day up to the per-day cap.
 *
 * A session counts on the zone-day it starts, so one that runs past midnight
 * still counts. Counted sessions never overlap, so a verdict of "ok" is never
 * optimistic. Spacing is ignored, because the allocator packs when it cannot
 * space.
 */

import { MAX_MENTORSHIP_SESSIONS_PER_DAY } from "@/utils/scheduling-engine/sessionCaps";
import type { Tx } from "@/lib/prisma";
import { dayStartInstant } from "@/lib/time/grid-zone";
import type { OwedWeek } from "@/lib/booking/owed-sessions";
import { readUnplacedPlanSessions } from "@/lib/booking/plan-demand";
import { customRowDaySlices } from "@/lib/booking/allocation/search/recurrence";
import { reportIncompleteWeeklyRows } from "@/lib/scheduling/incomplete-weekly-rows";
import { resolveSchedulingTimezone } from "@/lib/scheduling/schedulingTimezone";
import { ScheduleCalculationService } from "@/utils/scheduling-engine/ScheduleCalculationService";
import { WEEKLY_COVERAGE_SELECT } from "@/utils/scheduling-engine/availabilityCoverage";
import {
  buildCohostCommitmentFilter,
  buildDeadHoldFilter,
  OCCUPYING_OCCURRENCE_WHERE,
} from "@/utils/scheduling-engine/occupancyPolicy";
import {
  partitionWeeklyRows,
  weeklyRowIntervalsInRange,
} from "@/utils/schedule/weekly-projection";

const ATOM_MS = 30 * 60_000;
const DAY_MS = 24 * 60 * 60_000;

/** Weeks below this multiple of the weekly cadence are "tight": one busy week breaks them. */
export const FEASIBILITY_HEADROOM = 1.25;

export interface TimeSpan {
  startMs: number;
  endMs: number;
}

export interface FeasibilityInput {
  /** Published hours as absolute spans (weekly rows already projected, custom rows as stored). */
  windows: TimeSpan[];
  /** Time the expert already holds (confirmed sessions and live holds). */
  busy: TimeSpan[];
  /** The plan's scheduling zone: days and weeks are cut on its midnights. */
  zone: string;
  sessionMinutes: number;
  sessionsPerWeek: number;
  perDayCap: number;
  /** Earliest instant a session may start (now plus the purpose's lead time). */
  notBeforeMs: number;
  /** Plan weeks to assess, each seven zone-days from `weeksFromMs`'s zone-day. */
  weeks: number;
  /** Where week one starts, e.g. the plan week being filled; `notBeforeMs` when absent. */
  weeksFromMs?: number;
  /** Starts of this plan's own live sessions: they fill its weeks instead of competing for them. */
  ownSessionStarts?: readonly number[];
  /** Other sold plans' unplaced sessions, placed first so the buyer gets only what is left. */
  reservedSessions?: readonly OwedWeek[];
}

export interface WeekCapacity {
  /** First instant of the week's first zone-day. */
  weekStartMs: number;
  /** Sessions that fit this week ignoring existing bookings, capped by the cadence. */
  publishedCapacity: number;
  /** Sessions this week holds: the plan's own plus those that fit around existing bookings, capped by the cadence. */
  placeable: number;
}

export type FeasibilityReasonCode =
  | "NO_AVAILABILITY"
  | "SESSION_LONGER_THAN_WINDOWS"
  | "TOO_FEW_OPEN_HOURS"
  | "WEEKS_SHORT"
  | "LOW_HEADROOM";

export interface FeasibilityReason {
  code: FeasibilityReasonCode;
  /** Plain-language explanation for the expert; buyer copy is derived separately. */
  message: string;
}

export type FeasibilityVerdict = "impossible" | "tight" | "ok";

export interface FeasibilityReport {
  verdict: FeasibilityVerdict;
  weeks: WeekCapacity[];
  /** The longest single published window, in minutes (0 with none). */
  longestWindowMinutes: number;
  /** The best week's capacity from published hours alone, uncapped by the cadence. */
  bestWeekPublishedSessions: number;
  reasons: FeasibilityReason[];
}

const ceilAtom = (ms: number) => Math.ceil(ms / ATOM_MS) * ATOM_MS;
const floorAtom = (ms: number) => Math.floor(ms / ATOM_MS) * ATOM_MS;

/** The longest whole run of half-hour atoms in `spans`, in minutes. */
function longestSpanMinutes(spans: readonly TimeSpan[]): number {
  return spans.reduce(
    (longest, span) =>
      Math.max(
        longest,
        (floorAtom(span.endMs) - ceilAtom(span.startMs)) / 60_000,
      ),
    0,
  );
}

/** Merge overlapping or touching spans; input order does not matter. */
export function mergeSpans(spans: readonly TimeSpan[]): TimeSpan[] {
  const sorted = spans
    .filter((span) => span.endMs > span.startMs)
    .sort((a, b) => a.startMs - b.startMs);
  const merged: TimeSpan[] = [];
  for (const span of sorted) {
    const last = merged[merged.length - 1];
    if (last && span.startMs <= last.endMs) {
      last.endMs = Math.max(last.endMs, span.endMs);
    } else {
      merged.push({ ...span });
    }
  }
  return merged;
}

/** `free` minus `busy`, both merged first. */
export function subtractSpans(
  free: readonly TimeSpan[],
  busy: readonly TimeSpan[],
): TimeSpan[] {
  const taken = mergeSpans(busy);
  const out: TimeSpan[] = [];
  for (const span of mergeSpans(free)) {
    let cursor = span.startMs;
    for (const block of taken) {
      if (block.endMs <= cursor || block.startMs >= span.endMs) continue;
      if (block.startMs > cursor) {
        out.push({ startMs: cursor, endMs: block.startMs });
      }
      cursor = Math.max(cursor, block.endMs);
      if (cursor >= span.endMs) break;
    }
    if (cursor < span.endMs) out.push({ startMs: cursor, endMs: span.endMs });
  }
  return out;
}

/**
 * Sessions per zone-day, each on the day it starts: placed back to back from
 * the earliest lattice start in sorted, disjoint spans, at most `perDayCap` a day,
 * on top of the plan's own sessions in `ownStarts`.
 */
function sessionsByStartDay(
  spans: readonly TimeSpan[],
  days: readonly number[],
  sessionMs: number,
  perDayCap: number,
  notBeforeMs: number,
  ownStarts: readonly number[] = [],
): number[] {
  const counts = days
    .slice(0, -1)
    .map(
      (from, i) =>
        ownStarts.filter((start) => start >= from && start < days[i + 1])
          .length,
    );
  const horizon = days[days.length - 1];
  let day = 0;
  for (const span of spans) {
    const end = floorAtom(span.endMs);
    let cursor = ceilAtom(Math.max(span.startMs, notBeforeMs, days[0]));
    while (cursor + sessionMs <= end && cursor < horizon) {
      while (days[day + 1] <= cursor) day += 1;
      if (counts[day] < perDayCap) {
        counts[day] += 1;
        cursor += sessionMs;
      } else {
        cursor = ceilAtom(days[day + 1]);
      }
    }
  }
  return counts;
}

/** The earliest lattice start in `spans` that begins on [fromMs, dayEndMs) and fits `sessionMs`. */
function earliestStart(
  spans: readonly TimeSpan[],
  fromMs: number,
  dayEndMs: number,
  sessionMs: number,
): number | null {
  for (const span of spans) {
    const start = ceilAtom(Math.max(span.startMs, fromMs));
    if (start >= dayEndMs) break;
    if (start + sessionMs <= floorAtom(span.endMs)) return start;
  }
  return null;
}

/**
 * The zone-days on [fromMs, toMs) a plan can still take a session on: those
 * without one of its own, each clipped to the range.
 */
export function openPlanDays(
  plan: Pick<OwedWeek, "fromMs" | "toMs" | "zone" | "placedStarts">,
): TimeSpan[] {
  const count = Math.max(0, Math.ceil((plan.toMs - plan.fromMs) / DAY_MS) + 1);
  const days = zoneDayBoundaries(plan.fromMs, plan.zone, count);
  return days
    .slice(0, -1)
    .map((startMs, i) => ({ startMs, endMs: days[i + 1] }))
    .filter(
      (day) =>
        !plan.placedStarts.some((at) => at >= day.startMs && at < day.endMs),
    )
    .map((day) => ({
      startMs: Math.max(day.startMs, plan.fromMs),
      endMs: Math.min(day.endMs, plan.toMs),
    }))
    .filter((day) => day.startMs < day.endMs);
}

/**
 * Places other plans' owed sessions earliest-first, one a day per plan (the
 * allocator's auto order), and returns the time they take. A plan takes only
 * time it can use, and sessions that fit nowhere take nothing.
 */
function placeReservedSessions(
  free: readonly TimeSpan[],
  reservations: readonly OwedWeek[],
  notBeforeMs: number,
): TimeSpan[] {
  const taken: TimeSpan[] = [];
  for (const reservation of reservations) {
    const sessionMs = reservation.sessionMinutes * 60_000;
    let left = reservation.count;
    for (const day of openPlanDays(reservation)) {
      if (left === 0) break;
      const start = earliestStart(
        subtractSpans(free, taken),
        Math.max(day.startMs, notBeforeMs),
        day.endMs,
        sessionMs,
      );
      if (start === null || start + sessionMs > reservation.toMs) continue;
      taken.push({ startMs: start, endMs: start + sessionMs });
      left -= 1;
    }
  }
  return taken;
}

function clip(
  spans: readonly TimeSpan[],
  from: number,
  to: number,
): TimeSpan[] {
  const out: TimeSpan[] = [];
  for (const span of spans) {
    const startMs = Math.max(span.startMs, from);
    const endMs = Math.min(span.endMs, to);
    if (endMs > startMs) out.push({ startMs, endMs });
  }
  return out;
}

/** The first instant of each zone-day from `fromMs`'s day, `count + 1` boundaries. */
export function zoneDayBoundaries(
  fromMs: number,
  zone: string,
  count: number,
): number[] {
  const [year, month, day] = ScheduleCalculationService.dayKey(
    new Date(fromMs),
    zone,
  )
    .split("-")
    .map(Number);
  const boundaries: number[] = [];
  for (let offset = 0; offset <= count; offset += 1) {
    // A local-noon date names the calendar day; dayStartInstant reads its fields.
    boundaries.push(
      dayStartInstant(
        new Date(year, month - 1, day + offset, 12),
        zone,
      ).getTime(),
    );
  }
  return boundaries;
}

/**
 * The pure assessment. Each zone-day contributes at most `perDayCap` sessions;
 * each week at most `sessionsPerWeek`. "impossible" means no week can ever hold
 * the cadence from published hours alone; "tight" means some assessed week
 * cannot around today's bookings, or the best week has little headroom.
 */
export function assessFeasibility(input: FeasibilityInput): FeasibilityReport {
  const sessionMs = input.sessionMinutes * 60_000;
  const windows = mergeSpans(input.windows);
  const free = subtractSpans(windows, input.busy);
  const days = zoneDayBoundaries(
    input.weeksFromMs ?? input.notBeforeMs,
    input.zone,
    input.weeks * 7,
  );

  const longestWindowMinutes = longestSpanMinutes(windows);

  const publishedByDay = sessionsByStartDay(
    windows,
    days,
    sessionMs,
    input.perDayCap,
    input.notBeforeMs,
  );
  const reservedTime = placeReservedSessions(
    free,
    input.reservedSessions ?? [],
    input.notBeforeMs,
  );
  const placeableByDay = sessionsByStartDay(
    reservedTime.length > 0 ? subtractSpans(free, reservedTime) : free,
    days,
    sessionMs,
    input.perDayCap,
    input.notBeforeMs,
    input.ownSessionStarts,
  );
  const weekTotal = (byDay: readonly number[], week: number) =>
    byDay.slice(week * 7, week * 7 + 7).reduce((sum, n) => sum + n, 0);

  const weeks: WeekCapacity[] = [];
  let bestWeekPublishedSessions = 0;
  for (let week = 0; week < input.weeks; week += 1) {
    const published = weekTotal(publishedByDay, week);
    bestWeekPublishedSessions = Math.max(bestWeekPublishedSessions, published);
    weeks.push({
      weekStartMs: days[week * 7],
      publishedCapacity: Math.min(input.sessionsPerWeek, published),
      placeable: Math.min(
        input.sessionsPerWeek,
        weekTotal(placeableByDay, week),
      ),
    });
  }

  const reasons: FeasibilityReason[] = [];
  if (windows.length === 0) {
    reasons.push({
      code: "NO_AVAILABILITY",
      message: "No availability is published, so no session can be placed.",
    });
  } else if (longestWindowMinutes < input.sessionMinutes) {
    reasons.push({
      code: "SESSION_LONGER_THAN_WINDOWS",
      message: `Each session is ${input.sessionMinutes} minutes, but the longest published window is ${longestWindowMinutes} minutes.`,
    });
  } else if (bestWeekPublishedSessions < input.sessionsPerWeek) {
    reasons.push({
      code: "TOO_FEW_OPEN_HOURS",
      message: `The plan needs ${input.sessionsPerWeek} sessions a week (at most ${input.perDayCap} a day), but the published hours fit at most ${bestWeekPublishedSessions} in any week.`,
    });
  }
  if (reasons.length > 0) {
    return {
      verdict: "impossible",
      weeks,
      longestWindowMinutes,
      bestWeekPublishedSessions,
      reasons,
    };
  }

  const shortWeeks = weeks.filter(
    (week) => week.placeable < input.sessionsPerWeek,
  ).length;
  if (shortWeeks > 0) {
    reasons.push({
      code: "WEEKS_SHORT",
      message: `${shortWeeks} of the next ${weeks.length} weeks can't fit ${input.sessionsPerWeek} sessions${input.busy.length > 0 || reservedTime.length > 0 ? " around existing bookings" : ""}.`,
    });
  }
  if (
    bestWeekPublishedSessions <
    Math.ceil(input.sessionsPerWeek * FEASIBILITY_HEADROOM)
  ) {
    reasons.push({
      code: "LOW_HEADROOM",
      message: `The published hours fit only ${bestWeekPublishedSessions} sessions in the best week, so one busy day can leave a week short.`,
    });
  }
  return {
    verdict: reasons.length > 0 ? "tight" : "ok",
    weeks,
    longestWindowMinutes,
    bestWeekPublishedSessions,
    reasons,
  };
}

/** Sessions the first assessed week can hold around existing bookings. */
export function firstWeekPlaceable(report: FeasibilityReport): number {
  return report.weeks[0]?.placeable ?? 0;
}

/** The sessions the assessed weeks owe a buyer, and how many of them have open time. */
export function planRoom(
  report: Pick<FeasibilityReport, "weeks">,
  sessionsPerWeek: number,
): { fits: number; needed: number } {
  return {
    fits: report.weeks.reduce((sum, week) => sum + week.placeable, 0),
    needed: report.weeks.length * sessionsPerWeek,
  };
}

/**
 * Most of the plan has no open time, so checkout does not sell it. A week with
 * no published hours is left out: an expert on custom dates opens it later.
 */
export function mostSessionsDontFit(
  report: FeasibilityReport,
  sessionsPerWeek: number,
): boolean {
  const opened = report.weeks.filter((week) => week.publishedCapacity > 0);
  const { fits, needed } = planRoom({ weeks: opened }, sessionsPerWeek);
  return fits * 2 < needed;
}

/** The buyer-facing notice, or null when the plan fits comfortably. */
export function buyerFeasibilityNotice(
  report: FeasibilityReport,
  sessionsPerWeek: number,
): string | null {
  if (report.verdict === "ok") return null;
  const { fits, needed } = planRoom(report, sessionsPerWeek);
  if (fits >= needed) return null;
  const weeks = report.weeks.length;
  const span = weeks === 1 ? "week" : `${weeks} weeks`;
  return `This expert has open time for ${fits} of the ${needed} sessions in the first ${span} of this plan. Sessions that never get a time are refunded when the plan ends.`;
}

/** The published rows and held time for one expert over a range, as spans. */
export async function readFeasibilitySpans(
  db: Pick<Tx, "expertProfile" | "appointmentOccurrence">,
  expertProfileId: string,
  range: { fromMs: number; toMs: number },
  now: Date = new Date(),
): Promise<{ windows: TimeSpan[]; busy: TimeSpan[] }> {
  const from = new Date(range.fromMs);
  const to = new Date(range.toMs);
  const profile = await db.expertProfile.findUnique({
    where: { id: expertProfileId },
    select: {
      scheduleType: true,
      availabilityWindowsWeekly: { select: WEEKLY_COVERAGE_SELECT },
      availabilityWindowsCustom: {
        where: { endsAt: { gt: from }, startsAt: { lt: to } },
        select: { startsAt: true, endsAt: true },
      },
    },
  });
  if (!profile) return { windows: [], busy: [] };

  const windows: TimeSpan[] = [];
  // ScheduleType is exclusive: the dormant arm publishes nothing.
  if (profile.scheduleType === "WEEKLY") {
    const weekly = partitionWeeklyRows(profile.availabilityWindowsWeekly);
    reportIncompleteWeeklyRows(weekly.refused, {
      op: "feasibility",
      expertProfileId,
    });
    for (const row of weekly.usable) {
      for (const interval of weeklyRowIntervalsInRange(row, from, to)) {
        windows.push({
          startMs: interval.start.getTime(),
          endMs: interval.end.getTime(),
        });
      }
    }
  } else {
    for (const row of profile.availabilityWindowsCustom) {
      for (const slice of customRowDaySlices(row)) {
        windows.push({ startMs: slice.start.getTime(), endMs: slice.endMs });
      }
    }
  }

  const held = await db.appointmentOccurrence.findMany({
    where: {
      ...OCCUPYING_OCCURRENCE_WHERE,
      endsAt: { gt: from },
      startsAt: { lt: to },
      // The expert's own sessions, and those they co-host: the allocator treats both as busy.
      OR: [
        { expertProfileId },
        {
          appointment: { OR: buildCohostCommitmentFilter(expertProfileId) },
        },
      ],
      appointment: { deletedAt: null, NOT: buildDeadHoldFilter(now) },
    },
    select: { startsAt: true, endsAt: true },
  });
  const busy = held.map((row) => ({
    startMs: row.startsAt.getTime(),
    endMs: row.endsAt.getTime(),
  }));
  return { windows: clip(windows, range.fromMs, range.toMs), busy };
}

/** The client a feasibility read needs: the hours, the held time and the sold plans. */
type FeasibilityDb = Pick<
  Tx,
  "expertProfile" | "appointmentOccurrence" | "mentorship"
>;

/** Read and assess in one call: the shape every caller (editor, checkout, tray) uses. */
export async function assessExpertFeasibility(
  db: FeasibilityDb,
  params: Omit<FeasibilityInput, "windows" | "busy" | "reservedSessions"> & {
    expertProfileId: string;
    /** Plan editing ignores today's bookings; a buyer's checkout counts them. */
    countBookings: boolean;
    /** A buyer's checkout also counts other sold plans' unplaced sessions, except these. */
    planDemand?: { excludeMentorshipIds: readonly string[] };
  },
  now: Date = new Date(),
): Promise<FeasibilityReport> {
  const weeksFromMs = params.weeksFromMs ?? params.notBeforeMs;
  const fromMs = Math.min(weeksFromMs, params.notBeforeMs);
  const toMs = weeksFromMs + (params.weeks * 7 + 1) * DAY_MS;
  const spans = await readFeasibilitySpans(
    db,
    params.expertProfileId,
    { fromMs: fromMs - DAY_MS, toMs },
    now,
  );
  const reservedSessions =
    params.countBookings && params.planDemand
      ? await readUnplacedPlanSessions(db, {
          expertProfileId: params.expertProfileId,
          weekStarts: zoneDayBoundaries(
            weeksFromMs,
            params.zone,
            params.weeks * 7,
          ).filter((_, day) => day % 7 === 0),
          excludeMentorshipIds: params.planDemand.excludeMentorshipIds,
          now,
        })
      : undefined;
  return assessFeasibility({
    ...params,
    windows: spans.windows,
    busy: params.countBookings ? spans.busy : [],
    reservedSessions,
  });
}

/** Plan weeks the editor checks: four is the roll-forward horizon the plan is sold against. */
export const PLAN_FEASIBILITY_WEEKS = 4;

/** The weeks a purchase is judged on: never one after a short plan ends. */
export function purchaseFeasibilityWeeks(plan: {
  durationInWeeks: number | null;
}): number {
  return Math.min(
    PLAN_FEASIBILITY_WEEKS,
    plan.durationInWeeks ?? PLAN_FEASIBILITY_WEEKS,
  );
}

export interface PlanFeasibilityRefusal {
  status: 422;
  body: {
    error: string;
    code: "PLAN_NOT_FEASIBLE";
    reasons: FeasibilityReason[];
  };
}

export interface PlanFeasibilityOutcome {
  /** Set when a PUBLISHED plan can never be delivered: answer 422 and save nothing. */
  refusal: PlanFeasibilityRefusal | null;
  /** Shown to the expert on save when the plan is deliverable but brittle (or still a draft). */
  warnings: FeasibilityReason[];
}

/**
 * The plan editor's gate. A published plan whose cadence no week of the
 * expert's published hours can hold is refused with 422 `PLAN_NOT_FEASIBLE`;
 * a draft is saved with the same reasons as warnings, so an expert can author
 * a plan before publishing hours. Existing bookings are not counted: they move
 * week to week, while the published hours are what the plan is sold against.
 */
export async function planPublishFeasibility(
  db: FeasibilityDb,
  params: {
    expertProfileId: string;
    sessionsPerWeek: number;
    sessionMinutes: number;
    perDayCap: number;
    publishing: boolean;
  },
  now: Date = new Date(),
): Promise<PlanFeasibilityOutcome> {
  const owner = await db.expertProfile.findUnique({
    where: { id: params.expertProfileId },
    select: { user: { select: { timezone: true } } },
  });
  const report = await assessExpertFeasibility(
    db,
    {
      expertProfileId: params.expertProfileId,
      zone: resolveSchedulingTimezone(owner?.user?.timezone),
      sessionMinutes: params.sessionMinutes,
      sessionsPerWeek: params.sessionsPerWeek,
      perDayCap: params.perDayCap,
      notBeforeMs: now.getTime(),
      weeks: PLAN_FEASIBILITY_WEEKS,
      countBookings: false,
    },
    now,
  );
  if (report.verdict === "impossible" && params.publishing) {
    return {
      refusal: {
        status: 422,
        body: {
          error:
            "This plan can't be delivered from your published availability. " +
            report.reasons.map((reason) => reason.message).join(" ") +
            " Add hours, shorten the sessions or lower the sessions a week, or save it as a draft.",
          code: "PLAN_NOT_FEASIBLE",
          reasons: report.reasons,
        },
      },
      warnings: [],
    };
  }
  return { refusal: null, warnings: report.reasons };
}

/**
 * What the allocate page tells the expert about a mentorship's coming
 * weeks, counting today's bookings: nothing when every week fits, otherwise
 * which weeks can't and what happens to sessions that never get a time.
 */
export function hostFeasibilityWarnings(
  report: FeasibilityReport,
  sessionsPerWeek: number,
): string[] {
  if (report.verdict === "impossible") {
    return [
      ...report.reasons.map((reason) => reason.message),
      "Sessions that never get a time are refunded to the client when the plan ends.",
    ];
  }
  const { fits, needed } = planRoom(report, sessionsPerWeek);
  const missing = needed - fits;
  if (missing <= 0) return [];
  const weeks = report.weeks.length;
  const span = weeks === 1 ? "week" : `${weeks} weeks`;
  return [
    `${missing} ${missing === 1 ? "session" : "sessions"} of this plan can't fit in your open hours in the next ${span}. Open more hours, or sessions that never get a time are refunded to the client when the plan ends.`,
  ];
}

const durationWords = (minutes: number) => {
  if (minutes % 60 !== 0) return `${minutes} minutes`;
  return minutes === 60 ? "1 hour" : `${minutes / 60} hours`;
};

/**
 * The expert's warning when no open window holds one whole session: a session
 * cannot span a gap in the open hours, so no learner can book it until a longer window opens.
 */
export function sessionLongerThanWindowsWarning(
  sessionMinutes: number,
  longestWindowMinutes: number,
): FeasibilityReason | null {
  if (longestWindowMinutes >= sessionMinutes) return null;
  const hours =
    longestWindowMinutes > 0
      ? `your longest open window in the next ${PLAN_FEASIBILITY_WEEKS} weeks is ${longestWindowMinutes} minutes`
      : `you have no open hours in the next ${PLAN_FEASIBILITY_WEEKS} weeks`;
  return {
    code: "SESSION_LONGER_THAN_WINDOWS",
    message: `Learners can't book this yet: each session is ${durationWords(sessionMinutes)}, but ${hours}. Add a window of at least ${durationWords(sessionMinutes)} on your Availability page.`,
  };
}

/**
 * A published consultation is checked against the expert's open hours and
 * saved either way: hours change after publishing, so this warns, never refuses.
 */
export async function consultationPublishWarnings(
  db: FeasibilityDb,
  params: { expertProfileId: string; sessionMinutes: number },
  now: Date = new Date(),
): Promise<FeasibilityReason[]> {
  const nowMs = now.getTime();
  const toMs = nowMs + (PLAN_FEASIBILITY_WEEKS * 7 + 1) * DAY_MS;
  const { windows } = await readFeasibilitySpans(
    db,
    params.expertProfileId,
    { fromMs: nowMs - DAY_MS, toMs },
    now,
  );
  // Only the open time still ahead can be booked: a window already under way counts from now.
  const warning = sessionLongerThanWindowsWarning(
    params.sessionMinutes,
    longestSpanMinutes(clip(mergeSpans(windows), nowMs, toMs)),
  );
  return warning ? [warning] : [];
}

/** Whether the expert has open hours ahead, and how many sessions of this length their best week holds. */
export async function openHoursFit(
  db: FeasibilityDb,
  params: { expertProfileId: string; sessionMinutes: number },
  now: Date = new Date(),
): Promise<{ hasHours: boolean; sessionsAWeek: number }> {
  const owner = await db.expertProfile.findUnique({
    where: { id: params.expertProfileId },
    select: { user: { select: { timezone: true } } },
  });
  const report = await assessExpertFeasibility(
    db,
    {
      ...params,
      zone: resolveSchedulingTimezone(owner?.user?.timezone),
      sessionsPerWeek: 1,
      perDayCap: MAX_MENTORSHIP_SESSIONS_PER_DAY,
      notBeforeMs: now.getTime(),
      weeks: PLAN_FEASIBILITY_WEEKS,
      countBookings: false,
    },
    now,
  );
  return {
    hasHours: report.longestWindowMinutes > 0,
    sessionsAWeek: report.bestWeekPublishedSessions,
  };
}
