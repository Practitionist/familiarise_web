/**
 * What a learner hears after a booking and near a mentorship's end: one review email from a day after the last session
 * they attended, and one notice from a week before the plan ends. Each is claimed once per booking, goes at a waking
 * hour outside their quiet hours and by their own switches, and is dropped when a run comes too late for it.
 */
import { AppointmentStatus, type Prisma } from "@prisma/client";

import {
  assertExpertTakesDirectCheckout,
  assertExpertVerified,
  assertPlanOnSale,
} from "@/lib/booking/booking-rule-error";
import {
  lastInstantBefore,
  mentorshipEntitlement,
  soldTermsOf,
} from "@/lib/booking/entitlement";
import { liveLearnerSeat } from "@/lib/booking/participants";
import { planSaleRefusal } from "@/lib/api/plans/visibility";
import { startDeadlineShare } from "@/lib/cron/run-deadline";
import { withCronLock } from "@/lib/cron/with-cron-lock";
import { SESSION_REVIEW_ANCHOR } from "@/lib/dashboard/action-items";
import { mailZone } from "@/lib/email/preferences";
import type { StagedRecipientEmail } from "@/lib/email/send-to-recipients";
import { stageLearnerFollowUpEmailOnce } from "@/lib/email/senders/booking";
import type { RecipientClaim } from "@/lib/email/senders/shared";
import {
  inWakingHours,
  usersInQuietHours,
} from "@/lib/notifications/quiet-hours";
import { deriveTransactionId } from "@/lib/novu/outbox";
import { appointmentItemHref } from "@/lib/novu/resolve-href";
import { notifyMentorshipEnding } from "@/lib/novu/service";
import { flushNotificationsAfter } from "@/lib/novu/stage-then-attempt";
import { NOVU_WORKFLOWS, notificationScope } from "@/lib/novu/workflows";
import { createRunFailureReporter } from "@/lib/observability/run-failures";
import { isLiveRenewal } from "@/lib/payments/checkout/renewal";
import { BOOKING_FROZEN_DISPUTE_WHERE } from "@/lib/payments/dispute-status";
import prisma from "@/lib/prisma";
import { heldOccurrence, readReviewableSession } from "@/lib/reviews";
import { planTypeWord } from "@/lib/labels/plan-labels";
import { formatDateLabel } from "@/lib/time/display";
import { getAppUrl } from "@/lib/url";

const DAY_MS = 86_400_000;
/** A review is asked for from a day after the last session, when attendance is known, and never after a week. */
export const REVIEW_FROM_DAYS = 1;
export const REVIEW_UNTIL_DAYS = 7;
/** The end is told from a week before it, and never in its last three days. */
export const ENDING_FROM_DAYS = 7;
const ENDING_UNTIL_DAYS = 3;
/** A plan shorter than this would be told of its end as it starts. */
const SHORTEST_TOLD_PLAN_DAYS = 14;
/** Outlives every window above, so no run asks twice. */
const CLAIM_TTL_MS = 60 * DAY_MS;
/** Bookings read per page; a run pages on until its time is up. */
const PAGE = 100;
/** The ticker stops this job at 20 s, so nothing starts past this share of it. */
const START_BUDGET_SHARE = 0.6;

const claimOf = (scope: string, id: string): RecipientClaim => ({
  scope,
  key: () => id,
  ttlMs: CLAIM_TTL_MS,
});
const reviewClaim = (appointmentId: string) =>
  claimOf("booking.review-request", appointmentId);
const endingClaim = (mentorshipId: string) =>
  claimOf("mentorship.ending", mentorshipId);

export interface LearnerFollowUpsResult {
  reviewsAsked: number;
  endingsTold: number;
  failed: number;
  hasMore: boolean;
}

interface Run {
  now: Date;
  outOfTime: () => boolean;
  failures: ReturnType<typeof createRunFailureReporter>;
  result: LearnerFollowUpsResult;
}

const LIVE_SESSION = {
  isTentative: false,
  deletedAt: null,
  completionStatus: { notIn: ["CANCELLED", "RESCHEDULED"] },
} satisfies Prisma.AppointmentOccurrenceWhereInput;

/** Completed bookings whose last session ended inside the review window. */
function finishedInWindow(now: Date): Prisma.AppointmentWhereInput {
  const from = new Date(now.getTime() - REVIEW_UNTIL_DAYS * DAY_MS);
  const until = new Date(now.getTime() - REVIEW_FROM_DAYS * DAY_MS);
  return {
    deletedAt: null,
    occurrences: {
      some: { ...LIVE_SESSION, endsAt: { gt: from, lte: until } },
      none: { ...LIVE_SESSION, endsAt: { gt: until } },
    },
    OR: [
      { consultation: { status: "COMPLETED" } },
      { mentorship: { status: "COMPLETED" } },
      // One that led to a mentorship was held all the same.
      { trial: { status: { in: ["COMPLETED", "CONVERTED"] } } },
      { webinar: { status: "COMPLETED" } },
      { class: { status: "COMPLETED" } },
    ],
  };
}

const SEAT_SELECT = {
  id: true,
  userId: true,
  appointmentId: true,
  user: {
    select: { timezone: true, learnerProfile: { select: { id: true } } },
  },
} satisfies Prisma.AppointmentParticipantSelect;

/** Who of these may hear something now: awake, and outside their quiet hours. */
async function reachableNow(
  people: { userId: string; timezone: string | null }[],
  now: Date,
): Promise<Set<string>> {
  const awake = people
    .filter((p) => inWakingHours(now, mailZone(p.timezone)))
    .map((p) => p.userId);
  if (awake.length === 0) return new Set();
  const quiet = await usersInQuietHours(prisma, [...new Set(awake)], now);
  return new Set(awake.filter((id) => !quiet.has(id)));
}

/** The ids already decided under this claim's scope. */
async function claimed(claim: RecipientClaim, keys: string[]) {
  const rows = await prisma.idempotencyRecord.findMany({
    where: { scope: claim.scope, key: { in: keys } },
    select: { key: true, userId: true },
  });
  return new Set(rows.map((row) => `${row.key}:${row.userId}`));
}

/** Records a booking nobody is asked about, so no later run reads it again. */
async function decideNo(claim: RecipientClaim, userId: string) {
  const at = new Date();
  await prisma.idempotencyRecord.createMany({
    data: [
      {
        scope: claim.scope,
        key: claim.key(userId),
        userId,
        requestHash: claim.key(userId),
        completedAt: at,
        expiresAt: new Date(at.getTime() + claim.ttlMs),
      },
    ],
    skipDuplicates: true,
  });
}

type ReviewAnswer = "ask" | "no" | "wait";

/** Whether the learner was at the last session, once Stream's record of it, or our own verdict, is in. */
async function attendedLast(
  appointmentId: string,
  userId: string,
): Promise<ReviewAnswer> {
  const last = await prisma.appointmentOccurrence.findFirst({
    where: { appointmentId, ...LIVE_SESSION },
    orderBy: [{ endsAt: "desc" }, { id: "desc" }],
    select: {
      id: true,
      meeting: { select: { attendanceSettledAt: true } },
    },
  });
  if (!last) return "no";
  const held = await prisma.appointmentOccurrence.count({
    where: { id: last.id, ...heldOccurrence(userId) },
  });
  if (held > 0) return "ask";
  return last.meeting?.attendanceSettledAt ? "no" : "wait";
}

async function reviewAnswer(seat: {
  appointmentId: string;
  userId: string;
  learnerProfileId: string | null;
}) {
  const { appointmentId, userId, learnerProfileId } = seat;
  if (!learnerProfileId) return { answer: "no" as const };
  const disputes = await prisma.dispute.count({
    where: { payment: { appointmentId, userId } },
  });
  if (disputes > 0) return { answer: "no" as const };
  const attended = await attendedLast(appointmentId, userId);
  if (attended !== "ask") return { answer: attended };
  const session = await readReviewableSession(
    learnerProfileId,
    userId,
    appointmentId,
  );
  return session && !session.reviewed
    ? { answer: "ask" as const, session }
    : { answer: "no" as const };
}

/** Asks one learner, or settles that they are not asked; true when an email was staged. */
async function askForReview(seat: {
  appointmentId: string;
  userId: string;
  learnerProfileId: string | null;
}): Promise<boolean> {
  const claim = reviewClaim(seat.appointmentId);
  const decided = await reviewAnswer(seat);
  if (decided.answer === "wait") return false;
  if (decided.answer === "no" || !decided.session) {
    await decideNo(claim, seat.userId);
    return false;
  }
  const { expertName, title, appointmentType } = decided.session;
  const expert = expertName ?? "your expert";
  const { staged, renderFailures } = await stageLearnerFollowUpEmailOnce(
    {
      emailType: "REVIEW_REQUEST",
      entityRef: `appointment:${seat.appointmentId}`,
      userId: seat.userId,
      copy: {
        subject: `How was it with ${expert}?`,
        lines: [
          `Your ${planTypeWord(appointmentType)} ${title} with ${expert} has ended.`,
          "A short review helps other learners choose, and tells your expert what worked. It takes a minute, and you can change it later.",
        ],
        actionLabel: "Write a review",
      },
      href: `${appointmentItemHref(seat.appointmentId)}#${SESSION_REVIEW_ANCHOR}`,
    },
    claim,
  );
  if (renderFailures > 0) throw new Error("review email did not render");
  // Nothing staged means their switch is off, which settles it too.
  if (staged.length === 0) await decideNo(claim, seat.userId);
  await flushEmails(staged, "REVIEW_REQUEST");
  return staged.length > 0;
}

const flushEmails = (rows: StagedRecipientEmail[], emailType: string) =>
  flushNotificationsAfter(
    { emails: [{ rows, emailType }] },
    "learner-follow-ups",
  );

interface DueNotice {
  userId: string;
  timezone: string | null;
  /** Sends it; true when something went out now. */
  send: () => Promise<boolean>;
  context: Record<string, string>;
}

/**
 * Reads a cohort in id order, page by page, and sends what is due to everybody reachable now; answers how many went
 * out. It starts no page and no person once the run's time is up, and one failure never holds the others back.
 */
async function sendDue<Row extends { id: string }>(
  run: Run,
  name: string,
  read: (after: string | undefined) => Promise<Row[]>,
  dueOf: (rows: Row[]) => DueNotice[] | Promise<DueNotice[]>,
): Promise<number> {
  let sent = 0;
  let after: string | undefined;
  let rows: Row[];
  do {
    if (run.outOfTime()) {
      run.result.hasMore = true;
      return sent;
    }
    rows = await read(after);
    const due = await dueOf(rows);
    const reachable = await reachableNow(due, run.now);
    for (const notice of due.filter((d) => reachable.has(d.userId))) {
      if (run.outOfTime()) {
        run.result.hasMore = true;
        return sent;
      }
      try {
        if (await notice.send()) sent += 1;
      } catch (error) {
        run.result.failed += 1;
        run.failures.add(name, error, notice.context);
      }
    }
    after = rows.at(-1)?.id;
  } while (rows.length === PAGE);
  return sent;
}

const askForReviews = (run: Run): Promise<number> =>
  sendDue(
    run,
    "askForReview",
    (after) =>
      prisma.appointmentParticipant.findMany({
        relationLoadStrategy: "join",
        where: {
          ...liveLearnerSeat(),
          user: { erasedAt: null },
          appointment: finishedInWindow(run.now),
          ...(after ? { id: { gt: after } } : {}),
        },
        select: SEAT_SELECT,
        orderBy: { id: "asc" },
        take: PAGE,
      }),
    async (seats) => {
      const done = await claimed(
        reviewClaim(""),
        seats.map((seat) => seat.appointmentId),
      );
      return seats
        .filter((seat) => !done.has(`${seat.appointmentId}:${seat.userId}`))
        .map(({ appointmentId, userId, user }) => ({
          userId,
          timezone: user.timezone,
          send: () =>
            askForReview({
              appointmentId,
              userId,
              learnerProfileId: user.learnerProfile?.id ?? null,
            }),
          context: { appointmentId },
        }));
    },
  );

const ENDING_SELECT = {
  id: true,
  sessionsTotal: true,
  sessionsPerWeek: true,
  sessionsRefunded: true,
  schedulingPeriodStartsAt: true,
  schedulingTimezone: true,
  planEndsAt: true,
  renewal: { select: { status: true, deletedAt: true } },
  requestedBy: {
    select: { userId: true, user: { select: { timezone: true } } },
  },
  mentorshipPlan: {
    select: {
      id: true,
      title: true,
      status: true,
      archivedAt: true,
      visibility: true,
      organizationId: true,
      totalSessions: true,
      sessionsPerWeek: true,
      durationInMonths: true,
      expertProfile: {
        select: {
          isAcceptingRequests: true,
          bookingMode: true,
          verificationStatus: true,
          user: { select: { name: true } },
        },
      },
    },
  },
  appointment: {
    select: {
      id: true,
      organizationId: true,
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

type EndingPlan = Prisma.MentorshipGetPayload<{ select: typeof ENDING_SELECT }>;

/** Whether checkout would sell this plan to its learner again; the page itself answers for the expert's free time. */
function canBeRenewed(plan: EndingPlan): boolean {
  const { mentorshipPlan: offer } = plan;
  if (planSaleRefusal(offer)) return false;
  try {
    assertExpertTakesDirectCheckout("MENTORSHIP", offer.expertProfile);
    assertExpertVerified(offer.expertProfile, offer.title);
    assertPlanOnSale(offer, offer.title, plan.appointment?.organizationId);
    return true;
  } catch {
    return false;
  }
}

/** The plans that end inside the window, run their course, and have nothing else going on about their end. */
const endingInWindow = (now: Date): Prisma.MentorshipWhereInput => ({
  status: AppointmentStatus.APPROVED,
  deletedAt: null,
  planEndsAt: {
    gt: new Date(now.getTime() + ENDING_UNTIL_DAYS * DAY_MS),
    lte: new Date(now.getTime() + ENDING_FROM_DAYS * DAY_MS),
  },
  requestedBy: { user: { erasedAt: null } },
  appointment: {
    deletedAt: null,
    payments: { none: { disputes: { some: BOOKING_FROZEN_DISPUTE_WHERE } } },
  },
});

const endingBellKey = (mentorshipId: string) =>
  `mentorship-ending:${mentorshipId}`;

/** Tells one learner that the plan ends, in the app and by email, each once; true when either went out now. */
async function tellOfEnd(plan: EndingPlan): Promise<boolean> {
  const { appointment, planEndsAt, requestedBy, mentorshipPlan } = plan;
  if (!appointment || !planEndsAt) return false;
  const { userId } = requestedBy;
  const expertName = mentorshipPlan.expertProfile?.user.name ?? "your expert";
  const endsOn = formatDateLabel(lastInstantBefore(planEndsAt), {
    zone: plan.schedulingTimezone,
  });
  const unplacedSessions = mentorshipEntitlement({
    ...soldTermsOf(plan),
    occurrences: appointment.occurrences,
    schedulingPeriodStartsAt: plan.schedulingPeriodStartsAt,
    schedulingTimezone: plan.schedulingTimezone,
    planEndsAt,
  }).remaining;
  const renewable = canBeRenewed(plan);
  const href = renewable
    ? `/checkout/plans/mentorship/${mentorshipPlan.id}?renewsMentorshipId=${plan.id}`
    : appointmentItemHref(appointment.id);
  const key = endingBellKey(plan.id);

  const told = await prisma.notificationOutbox.count({
    where: {
      transactionId: deriveTransactionId(
        NOVU_WORKFLOWS.MENTORSHIP_ENDING,
        [userId],
        {},
        key,
      ),
    },
  });
  const bell =
    told > 0
      ? null
      : await notifyMentorshipEnding(
          userId,
          {
            ...notificationScope(appointment.organizationId),
            planTitle: mentorshipPlan.title,
            expertName,
            endsOn,
            endsAtIso: planEndsAt.toISOString(),
            unplacedSessions,
            renewable,
            dashboardUrl: href.startsWith("/") ? `${getAppUrl()}${href}` : href,
          },
          key,
          { deferAttempt: true, entityRef: `appointment:${appointment.id}` },
        );
  const { staged, renderFailures } = await stageLearnerFollowUpEmailOnce(
    {
      emailType: "MENTORSHIP_ENDING",
      entityRef: `appointment:${appointment.id}`,
      userId,
      copy: endingCopy({
        planTitle: mentorshipPlan.title,
        expertName,
        endsOn,
        unplacedSessions,
        renewable,
      }),
      href,
    },
    endingClaim(plan.id),
  );
  await flushNotificationsAfter(
    {
      bells: [bell?.staged],
      emails: [{ rows: staged, emailType: "MENTORSHIP_ENDING" }],
    },
    "learner-follow-ups",
  );
  if (renderFailures > 0) {
    throw new Error("mentorship-ending email did not render");
  }
  return Boolean(bell?.staged) || staged.length > 0;
}

function endingCopy(end: {
  planTitle: string;
  expertName: string;
  endsOn: string;
  unplacedSessions: number;
  renewable: boolean;
}) {
  const { unplacedSessions: left } = end;
  const noTime =
    left === 1
      ? "1 session still has no time. If it is not held by then, it is refunded."
      : `${left} sessions still have no time. Any not held by then is refunded.`;
  return {
    subject: `Your mentorship with ${end.expertName} ends on ${end.endsOn}`,
    lines: [
      `${end.planTitle} ends on ${end.endsOn}.`,
      ...(left > 0 ? [noTime] : []),
      ...(end.renewable
        ? [
            `To go on with ${end.expertName}, renew it. The new one starts when this one ends, and nothing is charged unless you choose it.`,
          ]
        : []),
    ],
    actionLabel: end.renewable
      ? "Renew your mentorship"
      : "Open your mentorship",
  };
}

/** A plan long enough to be told of, with no renewal bought yet. */
const isTold = (plan: EndingPlan): boolean =>
  plan.planEndsAt !== null &&
  plan.planEndsAt.getTime() - plan.schedulingPeriodStartsAt.getTime() >=
    SHORTEST_TOLD_PLAN_DAYS * DAY_MS &&
  !(plan.renewal && isLiveRenewal(plan.renewal));

const tellOfEnds = (run: Run): Promise<number> =>
  sendDue(
    run,
    "tellOfEnd",
    (after) =>
      prisma.mentorship.findMany({
        relationLoadStrategy: "join",
        where: {
          ...endingInWindow(run.now),
          ...(after ? { id: { gt: after } } : {}),
        },
        select: ENDING_SELECT,
        orderBy: { id: "asc" },
        take: PAGE,
      }),
    (plans) =>
      plans.filter(isTold).map((plan) => ({
        userId: plan.requestedBy.userId,
        timezone: plan.requestedBy.user.timezone,
        send: () => tellOfEnd(plan),
        context: { mentorshipId: plan.id },
      })),
  );

/** The `learner-follow-ups` job: the plans that end first, then the reviews. Failures are reported once per run. */
export async function sendLearnerFollowUps(
  opts: { now?: Date } = {},
): Promise<LearnerFollowUpsResult> {
  return withCronLock("learner-follow-ups", { failMode: "open" }, async () => {
    const run: Run = {
      now: opts.now ?? new Date(),
      outOfTime: startDeadlineShare(START_BUDGET_SHARE),
      failures: createRunFailureReporter("bookings"),
      result: { reviewsAsked: 0, endingsTold: 0, failed: 0, hasMore: false },
    };
    try {
      run.result.endingsTold = await tellOfEnds(run);
      run.result.reviewsAsked = await askForReviews(run);
    } finally {
      run.failures.flush();
    }
    return run.result;
  });
}
