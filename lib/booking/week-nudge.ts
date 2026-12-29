// The expert's reminder ladder for plan weeks that still have sessions to
// place. Daytime only: the ladder starts at 09:00 on the week's first day in
// the expert's zone, runs on that day, the next and the third (+0/+1/+3
// days), and anything due outside 08:00–21:00 local (or inside the
// expert's quiet hours) waits for the next run. One bell and one email per
// expert per local day list every plan due; the outbox rows dedupe.

import { formatInTimeZone, fromZonedTime } from "date-fns-tz";
import { AppointmentStatus, type Prisma } from "@prisma/client";
import prisma, { type PrismaLike } from "@/lib/prisma";
import {
  holdsPlanWeek,
  lastInstantBefore,
  planWeekNumber,
  planWeekStartsAt,
  soldTermsOf,
  mentorshipEntitlement,
  type MentorshipEntitlementInput,
} from "@/lib/booking/entitlement";
import {
  EMAIL_BUDGET_MS,
  MENTORSHIP_WEEK_NUDGE_EMAIL_TYPE,
  sendUnplacedWeekNudgeEmail,
  unplacedWeekNudgeEntityRef,
} from "@/lib/email";
import { notifyUnplacedWeekNudge } from "@/lib/novu/service";
import { NOVU_WORKFLOWS, notificationScope } from "@/lib/novu/workflows";
import { deriveTransactionId } from "@/lib/novu/outbox";
import { appointmentItemHref } from "@/lib/novu/resolve-href";
import { isOrgFundedLegs } from "@/lib/payments/org-funded";
import { payingOrgOperatorIds } from "@/lib/booking/org-operators";
import {
  planNoticeTransactionId,
  tellPlanLearner,
  weekClosedNotice,
} from "@/lib/booking/plan-learner-notice";
import { reportStandingFinding } from "@/lib/observability/standing-finding";
import { formatDateRangeLabel } from "@/lib/time/display";
import { getAppUrl } from "@/lib/url";
import {
  inWakingHours,
  usersInQuietHours,
} from "@/lib/notifications/quiet-hours";

/** Days after the week's first morning on which the expert is reminded. */
export const WEEK_NUDGE_DAYS = [0, 1, 3] as const;
/** The expert's last reminder of a week, on which the organisation that pays hears too. */
const OPERATOR_LADDER_DAY = Math.max(...WEEK_NUDGE_DAYS);
/** The ladder's first reminder, local time on the week's first day. */
const LADDER_START_HOUR = 9;
/** The learner hears of a week that ended with sessions not placed within this long of its end. */
const WEEK_CLOSED_NOTICE_MS = 3 * 86_400_000;
/** Experts read per page and pages per run (keyset over id, a fair rotation). */
const NUDGE_PAGE = 200;
const NUDGE_PAGES = 5;

export interface WeekNudge {
  weekNumber: number;
  weekCount: number;
  sessionsToPlace: number;
  weekStartsAt: Date;
  weekEndsAt: Date;
  /** Which of {@link WEEK_NUDGE_DAYS} today is. */
  ladderDay: number;
}

const localHour = (instant: Date, zone: string) =>
  Number(formatInTimeZone(instant, zone, "H"));

/**
 * The plan week the expert is reminded about today, or null. Only the
 * CURRENT plan week counts (a next week opened early is the expert being
 * ahead), and only on a ladder day from 09:00 local on the week's first day.
 */
export function weekNudgeFor(
  input: MentorshipEntitlementInput,
  now: Date,
  expertZone: string,
): WeekNudge | null {
  const entitlement = mentorshipEntitlement({ ...input, now });
  const { nextBatch, ordinal, count, windowEnd } = entitlement.cycle;
  if (nextBatch === 0) return null;
  if (ordinal !== planWeekNumber(input, now) - 1) return null;
  const weekStartsAt = planWeekStartsAt(input, ordinal);
  // The first local morning at or after the week opens, in the expert's zone.
  const morningOf = (day: string) =>
    fromZonedTime(
      `${day}T${String(LADDER_START_HOUR).padStart(2, "0")}:00:00`,
      expertZone,
    );
  let firstDay = formatInTimeZone(weekStartsAt, expertZone, "yyyy-MM-dd");
  if (morningOf(firstDay) < weekStartsAt) {
    firstDay = formatInTimeZone(
      new Date(weekStartsAt.getTime() + 86_400_000),
      expertZone,
      "yyyy-MM-dd",
    );
  }
  const ladderStart = morningOf(firstDay);
  if (now < ladderStart) return null;
  const today = formatInTimeZone(now, expertZone, "yyyy-MM-dd");
  const daysIn = Math.round(
    (Date.parse(`${today}T00:00:00Z`) - Date.parse(`${firstDay}T00:00:00Z`)) /
      86_400_000,
  );
  if (!(WEEK_NUDGE_DAYS as readonly number[]).includes(daysIn)) return null;
  // Every ladder day starts at the same local hour, so one expert's plans
  // due today are all due in the same run and one daily batch carries them.
  if (localHour(now, expertZone) < LADDER_START_HOUR) return null;
  return {
    weekNumber: ordinal + 1,
    weekCount: count,
    sessionsToPlace: nextBatch,
    weekStartsAt,
    weekEndsAt: windowEnd,
    ladderDay: daysIn,
  };
}

/**
 * The plan week that has just ended with sessions never placed, or null; `twice` when the week before it did too. A
 * session that was placed and then voided had its time.
 */
function closedWeekShort(
  input: MentorshipEntitlementInput,
  now: Date,
): { weekNumber: number; notPlaced: number; twice: boolean } | null {
  const { remaining, cycle } = mentorshipEntitlement({ ...input, now });
  const weekNumber = planWeekNumber(input, now) - 1;
  if (weekNumber < 1 || remaining <= 0) return null;
  const endedAt = planWeekStartsAt(input, weekNumber);
  if (now.getTime() - endedAt.getTime() > WEEK_CLOSED_NOTICE_MS) return null;
  const short = (week: number) =>
    cycle.capacity -
    input.occurrences.filter(
      (o) =>
        (holdsPlanWeek(o) ||
          (o.completionStatus === "VOIDED" && !o.deletedAt)) &&
        planWeekNumber(input, new Date(o.startsAt)) === week,
    ).length;
  const notPlaced = Math.min(short(weekNumber), remaining);
  if (notPlaced <= 0) return null;
  return {
    weekNumber,
    notPlaced,
    twice: weekNumber > 1 && short(weekNumber - 1) > 0,
  };
}

const weekClosedKey = (mentorshipId: string, weekNumber: number) =>
  `mentorship-week-closed:${mentorshipId}:${weekNumber}`;

/** The plans whose learner is told now that a week closed short, in the plan's waking hours. */
const closedWeeksDue = (plans: readonly NudgePlan[], now: Date) =>
  plans.flatMap((sub) => {
    if (!sub.appointment || !inWakingHours(now, sub.schedulingTimezone)) {
      return [];
    }
    const closed = closedWeekShort(entitlementInputOf(sub), now);
    return closed ? [{ sub, appointment: sub.appointment, closed }] : [];
  });

/**
 * The idle probe's question: would a run now tell a learner of a closed short week, or remind an expert of an open one?
 * Its budget is the smallest a run reads, so a longer list of experts always counts as work.
 */
export async function hasWeekNoticeToSend(
  db: PrismaLike,
  now: Date,
): Promise<boolean> {
  const { plans, whole } = await readNudgeablePlans(db, now, NUDGE_PAGE);
  if (!whole) return true;
  const closed = closedWeeksDue(plans, now);
  if (closed.length > 0 && !(await allLearnersTold(db, closed))) return true;
  const experts = await expertsAwake(db, nudgesByExpert(plans, now), now);
  const staged = await stagedNudges(db, experts);
  return experts.some((d) => !(staged(d).bell && staged(d).email));
}

/** Whether every one of these closed weeks has reached its learner's outbox. */
async function allLearnersTold(
  db: PrismaLike,
  due: ReturnType<typeof closedWeeksDue>,
): Promise<boolean> {
  const ids = due.map(({ sub, closed }) =>
    planNoticeTransactionId(
      weekClosedKey(sub.id, closed.weekNumber),
      sub.requestedBy.userId,
    ),
  );
  const told = await db.notificationOutbox.count({
    where: { transactionId: { in: ids } },
  });
  return told >= ids.length;
}

/**
 * Tells each learner once that a week of their plan ended with sessions never placed, and operations of a plan where
 * that happened two weeks in a row. A learner in their quiet hours hears on a later run.
 */
async function tellOfClosedWeeks(
  plans: readonly NudgePlan[],
  now: Date,
): Promise<void> {
  const due = closedWeeksDue(plans, now);
  if (due.length === 0) return;
  const quiet = await usersInQuietHours(
    prisma,
    [...new Set(due.map(({ sub }) => sub.requestedBy.userId))],
    now,
  );
  for (const { sub, appointment, closed } of due) {
    if (quiet.has(sub.requestedBy.userId)) continue;
    await tellPlanLearner({
      key: weekClosedKey(sub.id, closed.weekNumber),
      learnerUserId: sub.requestedBy.userId,
      appointmentId: appointment.id,
      organizationId: appointment.organizationId,
      notice: weekClosedNotice({
        planTitle: sub.mentorshipPlan.title,
        weekNumber: closed.weekNumber,
        notPlaced: closed.notPlaced,
      }),
    });
  }
  const twice = due.filter(({ closed }) => closed.twice);
  await reportStandingFinding({
    key: "week-nudge:two-weeks-not-placed",
    ids: twice.map(({ sub, closed }) => `${sub.id}:week:${closed.weekNumber}`),
    message: `${twice.length} mentorship(s) ended two weeks in a row with sessions never placed`,
  });
}

/** The outbox key for one expert's reminder on one local day. */
export function weekNudgeDedupeKey(
  expertProfileId: string,
  localDay: string,
): string {
  return `mentorship-weeks:${expertProfileId}:${localDay}`;
}

interface DuePlan {
  mentorshipId: string;
  /** The booking and the parties, when an organisation paid for it. */
  paidByOrg: {
    organizationId: string;
    appointmentId: string;
    parties: string[];
  } | null;
  learnerName: string;
  planTitle: string;
  url: string;
  nudge: WeekNudge;
  zone: string;
}

/** Plans an expert may be reminded about: live, scheduled, nothing moving. */
const nudgeablePlans = (now: Date): Prisma.MentorshipWhereInput => ({
  status: AppointmentStatus.APPROVED,
  deletedAt: null,
  OR: [{ planEndsAt: null }, { planEndsAt: { gt: now } }],
  appointment: {
    deletedAt: null,
    occurrences: {
      some: { isTentative: false, deletedAt: null },
      none: { isTentative: true, deletedAt: null },
    },
  },
});

/**
 * Where this run's read starts: plans in id order from an offset that moves
 * by one budget every hour, wrapping, so a run that reads `budget` plans
 * reaches every plan within ceil(total / budget) hours however many there are.
 */
export function rotationOffset(
  total: number,
  budget: number,
  now: Date,
): number {
  if (total <= budget) return 0;
  return (Math.floor(now.getTime() / 3_600_000) * budget) % total;
}

const NUDGE_PLAN_SELECT = {
  id: true,
  sessionsTotal: true,
  sessionsPerWeek: true,
  sessionsRefunded: true,
  schedulingPeriodStartsAt: true,
  schedulingTimezone: true,
  planEndsAt: true,
  requestedBy: { select: { userId: true, user: { select: { name: true } } } },
  mentorshipPlan: {
    select: {
      title: true,
      totalSessions: true,
      sessionsPerWeek: true,
      durationInMonths: true,
      expertProfile: {
        select: { id: true, user: { select: { id: true, timezone: true } } },
      },
    },
  },
  appointment: {
    select: {
      id: true,
      organizationId: true,
      payments: {
        where: { paymentStatus: "SUCCEEDED", deletedAt: null },
        select: { legs: { select: { source: true } } },
      },
      occurrences: {
        select: {
          startsAt: true,
          endsAt: true,
          completionStatus: true,
          isTentative: true,
          deletedAt: true,
        },
      },
    },
  },
} satisfies Prisma.MentorshipSelect;

type NudgePlan = Prisma.MentorshipGetPayload<{
  select: typeof NUDGE_PLAN_SELECT;
}>;

/**
 * The nudgeable plans of at most `budget` experts, every plan of each:
 * experts are read by keyset on id from the rotating start (see
 * `rotationOffset`), from the pivot to the end and then from the start, and
 * each selected expert's plans are read in full, so one expert's
 * daily reminder is never split across runs. `whole` says that every such expert fitted.
 */
async function readNudgeablePlans(
  db: PrismaLike,
  now: Date,
  budget: number,
): Promise<{ plans: NudgePlan[]; whole: boolean }> {
  const plans = nudgeablePlans(now);
  const where: Prisma.ExpertProfileWhereInput = {
    mentorshipPlans: { some: { mentorships: { some: plans } } },
  };
  const total = await db.expertProfile.count({ where });
  const whole = total <= budget;
  const offset = rotationOffset(total, budget, now);
  const pivot =
    offset > 0
      ? (
          await db.expertProfile.findFirst({
            where,
            orderBy: { id: "asc" },
            skip: offset,
            select: { id: true },
          })
        )?.id
      : undefined;
  const segments: Prisma.ExpertProfileWhereInput[] = pivot
    ? [{ id: { gte: pivot } }, { id: { lt: pivot } }]
    : [{}];
  const expertIds: string[] = [];
  for (const segment of segments) {
    let cursor: string | undefined;
    while (expertIds.length < budget) {
      const take = Math.min(NUDGE_PAGE, budget - expertIds.length);
      const page = await db.expertProfile.findMany({
        where: {
          AND: [where, segment, ...(cursor ? [{ id: { gt: cursor } }] : [])],
        },
        select: { id: true },
        orderBy: { id: "asc" },
        take,
      });
      expertIds.push(...page.map((row) => row.id));
      if (page.length < take) break;
      cursor = page[page.length - 1].id;
    }
  }
  if (expertIds.length === 0) return { plans: [], whole };
  const rows = await db.mentorship.findMany({
    where: {
      AND: [plans, { mentorshipPlan: { expertProfileId: { in: expertIds } } }],
    },
    select: NUDGE_PLAN_SELECT,
    orderBy: { id: "asc" },
  });
  return { plans: rows, whole };
}

const entitlementInputOf = (sub: NudgePlan): MentorshipEntitlementInput => ({
  ...soldTermsOf(sub),
  occurrences: sub.appointment?.occurrences ?? [],
  schedulingPeriodStartsAt: sub.schedulingPeriodStartsAt,
  schedulingTimezone: sub.schedulingTimezone,
  planEndsAt: sub.planEndsAt,
});

/** The reminder one plan is owed now, with its expert, or null. */
function dueNudgeFor(
  sub: NudgePlan,
  now: Date,
): {
  expertProfileId: string;
  userId: string;
  zone: string;
  plan: DuePlan;
} | null {
  const plan = sub.mentorshipPlan;
  const expert = plan.expertProfile;
  const zone = expert.user.timezone ?? sub.schedulingTimezone;
  if (!inWakingHours(now, zone)) return null;
  const nudge = weekNudgeFor(entitlementInputOf(sub), now, zone);
  if (!nudge) return null;
  const { appointment } = sub;
  const paidByOrg =
    appointment?.organizationId &&
    appointment.payments.some((payment) => isOrgFundedLegs(payment.legs))
      ? {
          organizationId: appointment.organizationId,
          appointmentId: appointment.id,
          parties: [expert.user.id, sub.requestedBy.userId],
        }
      : null;
  return {
    expertProfileId: expert.id,
    userId: expert.user.id,
    zone,
    plan: {
      mentorshipId: sub.id,
      paidByOrg,
      learnerName: sub.requestedBy.user.name ?? "Your client",
      planTitle: plan.title,
      // The allocate page, where "Auto-schedule this week" is one tap.
      url: `${getAppUrl()}/dashboard/expert/${expert.id}/requests/${encodeURIComponent(sub.id)}/allocate?type=subscription`,
      nudge,
      zone: sub.schedulingTimezone,
    },
  };
}

interface DueExpert {
  expertProfileId: string;
  userId: string;
  zone: string;
  plans: DuePlan[];
  dedupeKey: string;
  transactionId: string;
  entityRef: string;
}

/** One expert's bell and email; each arm skipped when already staged. */
async function sendExpertNudge(
  d: DueExpert,
  now: Date,
  staged: { bell: boolean; email: boolean },
): Promise<void> {
  const weeks = d.plans.map((p) => ({
    learnerName: p.learnerName,
    planTitle: p.planTitle,
    number: p.nudge.weekNumber,
    count: p.nudge.weekCount,
    sessions: p.nudge.sessionsToPlace,
    range: formatDateRangeLabel(
      p.nudge.weekStartsAt,
      lastInstantBefore(p.nudge.weekEndsAt),
      { zone: p.zone },
    ),
    url: p.url,
  }));
  if (!staged.bell) {
    await notifyUnplacedWeekNudge(
      d.userId,
      {
        ...notificationScope(null),
        learnerName: weeks[0].learnerName,
        planTitle: weeks[0].planTitle,
        appointmentType: "MENTORSHIP",
        dashboardUrl:
          weeks.length === 1
            ? weeks[0].url
            : `${getAppUrl()}/dashboard/expert/${d.expertProfileId}/requests?type=subscription`,
        weekSummary: weekSummary(weeks),
      },
      d.dedupeKey,
    );
  }
  if (!staged.email) {
    const mailed = await sendUnplacedWeekNudgeEmail(
      {
        expertProfileId: d.expertProfileId,
        expertUserId: d.userId,
        localDay: formatInTimeZone(now, d.zone, "yyyy-MM-dd"),
        weeks,
      },
      EMAIL_BUDGET_MS.JOB,
    );
    if (mailed.failed > 0 && mailed.sent === 0) {
      throw new Error("week nudge email neither sent nor staged");
    }
  }
}

/**
 * On the expert's last reminder of a week, one bell to each operator of the organisation that paid for the plan, once
 * per plan week. An operator inside their quiet hours hears on a later run that day.
 */
async function tellPayingOrgs(
  plans: readonly DuePlan[],
  now: Date,
): Promise<void> {
  const notices: {
    userId: string;
    plan: DuePlan;
    paidBy: NonNullable<DuePlan["paidByOrg"]>;
    dedupeKey: string;
    transactionId: string;
  }[] = [];
  for (const plan of plans) {
    const paidBy = plan.paidByOrg;
    if (!paidBy || plan.nudge.ladderDay !== OPERATOR_LADDER_DAY) continue;
    const dedupeKey = `mentorship-week-operators:${plan.mentorshipId}:${plan.nudge.weekNumber}`;
    const operators = await payingOrgOperatorIds(
      paidBy.organizationId,
      paidBy.parties,
    );
    for (const userId of operators) {
      const transactionId = deriveTransactionId(
        NOVU_WORKFLOWS.NEW_BOOKING_REQUEST,
        [userId],
        {},
        dedupeKey,
      );
      notices.push({ userId, plan, paidBy, dedupeKey, transactionId });
    }
  }
  if (notices.length === 0) return;
  const [quiet, staged] = await Promise.all([
    usersInQuietHours(prisma, [...new Set(notices.map((n) => n.userId))], now),
    prisma.notificationOutbox
      .findMany({
        where: { transactionId: { in: notices.map((n) => n.transactionId) } },
        select: { transactionId: true },
      })
      .then((rows) => new Set(rows.map((row) => row.transactionId))),
  ]);
  for (const n of notices) {
    if (quiet.has(n.userId) || staged.has(n.transactionId)) continue;
    await notifyUnplacedWeekNudge(
      n.userId,
      {
        ...notificationScope(n.paidBy.organizationId),
        learnerName: n.plan.learnerName,
        planTitle: n.plan.planTitle,
        appointmentType: "MENTORSHIP",
        dashboardUrl: appointmentItemHref(n.paidBy.appointmentId),
        weekSummary: weekSummary([
          {
            learnerName: n.plan.learnerName,
            number: n.plan.nudge.weekNumber,
            sessions: n.plan.nudge.sessionsToPlace,
          },
        ]),
        forOperators: true,
      },
      n.dedupeKey,
    );
  }
}

/**
 * Remind experts whose plans have an open week with sessions left to
 * place. Plans never scheduled are the 48 h cohort's; a plan with a move in
 * flight (a tentative row) waits for it. Reads at most a budget of plans
 * (see `readNudgeablePlans`); writes only the outbox.
 */
export async function nudgeUnplacedPlanWeeks(limits: {
  maxRequests: number;
}): Promise<{ nudged: number; errors: string[] }> {
  const errors: string[] = [];
  // A failed read never throws into the job: the expiry stages after it run.
  try {
    return await runWeekNudges(limits, errors);
  } catch (error) {
    errors.push(`Week reminders stopped: ${error}`);
    return { nudged: 0, errors };
  }
}

type ExpertNudges = Map<
  string,
  { userId: string; zone: string; plans: DuePlan[] }
>;

/** The open weeks to remind of now, by expert. */
function nudgesByExpert(plans: readonly NudgePlan[], now: Date): ExpertNudges {
  const byExpert: ExpertNudges = new Map();
  for (const sub of plans) {
    const due = dueNudgeFor(sub, now);
    if (!due) continue;
    const entry = byExpert.get(due.expertProfileId) ?? {
      userId: due.userId,
      zone: due.zone,
      plans: [],
    };
    entry.plans.push(due.plan);
    byExpert.set(due.expertProfileId, entry);
  }
  return byExpert;
}

/** Those experts outside their quiet hours, on top of the waking window, for the email as for the bell. */
async function expertsAwake(
  db: PrismaLike,
  byExpert: ExpertNudges,
  now: Date,
): Promise<DueExpert[]> {
  if (byExpert.size === 0) return [];
  const quiet = await usersInQuietHours(
    db,
    [...byExpert.values()].map((c) => c.userId),
    now,
  );
  return [...byExpert].flatMap(([expertProfileId, c]) => {
    if (quiet.has(c.userId)) return [];
    const localDay = formatInTimeZone(now, c.zone, "yyyy-MM-dd");
    const dedupeKey = weekNudgeDedupeKey(expertProfileId, localDay);
    return [
      {
        ...c,
        expertProfileId,
        dedupeKey,
        transactionId: deriveTransactionId(
          NOVU_WORKFLOWS.NEW_BOOKING_REQUEST,
          [c.userId],
          {},
          dedupeKey,
        ),
        entityRef: unplacedWeekNudgeEntityRef(expertProfileId, localDay),
      },
    ];
  });
}

/** Two outboxes, two guards, so one arm's lapse never silences the other. */
async function stagedNudges(
  db: PrismaLike,
  due: readonly DueExpert[],
): Promise<(d: DueExpert) => { bell: boolean; email: boolean }> {
  if (due.length === 0) return () => ({ bell: false, email: false });
  const bells = await db.notificationOutbox.findMany({
    where: { transactionId: { in: due.map((d) => d.transactionId) } },
    select: { transactionId: true },
  });
  const emails = await db.emailOutbox.findMany({
    where: {
      emailType: MENTORSHIP_WEEK_NUDGE_EMAIL_TYPE,
      entityRef: { in: due.map((d) => d.entityRef) },
    },
    select: { entityRef: true },
  });
  const bellStaged = new Set(bells.map((row) => row.transactionId));
  const emailStaged = new Set(emails.map((row) => row.entityRef));
  return (d) => ({
    bell: bellStaged.has(d.transactionId),
    email: emailStaged.has(d.entityRef),
  });
}

async function runWeekNudges(
  limits: { maxRequests: number },
  errors: string[],
): Promise<{ nudged: number; errors: string[] }> {
  const now = new Date();
  const budget =
    Math.min(
      NUDGE_PAGES,
      Math.max(1, Math.ceil(limits.maxRequests / NUDGE_PAGE)),
    ) * NUDGE_PAGE;
  let byExpert: ExpertNudges;
  try {
    const { plans } = await readNudgeablePlans(prisma, now, budget);
    await tellOfClosedWeeks(plans, now).catch((error: unknown) => {
      // The experts' own reminders still go out.
      errors.push(`Failed to tell learners about plan weeks: ${error}`);
    });
    byExpert = nudgesByExpert(plans, now);
  } catch (error) {
    errors.push(`Failed to read plan weeks: ${error}`);
    return { nudged: 0, errors };
  }
  if (byExpert.size === 0) return { nudged: 0, errors };

  try {
    await tellPayingOrgs(
      [...byExpert.values()].flatMap((expert) => expert.plans),
      now,
    );
  } catch (error) {
    // The experts' own reminders still go out.
    errors.push(`Failed to tell organisations about plan weeks: ${error}`);
  }

  const due = await expertsAwake(prisma, byExpert, now);
  if (due.length === 0) return { nudged: 0, errors };
  const stagedOf = await stagedNudges(prisma, due);

  let nudged = 0;
  for (const d of due) {
    const staged = stagedOf(d);
    if (staged.bell && staged.email) continue;
    try {
      // Sequential, so the sends stay within the job's email budget.
      await sendExpertNudge(d, now, staged);
      nudged += 1;
    } catch (error) {
      errors.push(
        `Week nudge failed for expert ${d.expertProfileId}: ${error}`,
      );
    }
  }
  console.log(`✅ Sent ${nudged} plan-week reminders`);
  return { nudged, errors };
}

/** "Priya's week 5 (2 sessions) and 2 more plans need session times this week." */
export function weekSummary(
  weeks: ReadonlyArray<{
    learnerName: string;
    number: number;
    sessions: number;
  }>,
): string {
  const [first, ...rest] = weeks;
  const sessions =
    first.sessions === 1 ? "1 session" : `${first.sessions} sessions`;
  const head = `${first.learnerName}'s week ${first.number} (${sessions})`;
  if (rest.length === 0) return `${head} still needs session times.`;
  const more = rest.length === 1 ? "1 more plan" : `${rest.length} more plans`;
  return `${head} and ${more} need session times this week.`;
}
