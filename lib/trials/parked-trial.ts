/**
 * The exit for a trial left without a time: `SCHEDULED`, its session released by a move whose restore could not land,
 * nothing re-placed and no proposal open. After 7 days it ends `CANCELLED` with whatever was paid owed back in the same
 * commit, both people are told, and the pair may book a trial again. The expert gets
 * a strike only if they started that move.
 */
import { Prisma, TrialStatus } from "@prisma/client";

import prisma, { type PrismaLike } from "@/lib/prisma";
import { withSerializableRetry } from "@/lib/db/serializable-retry";
import { IllegalTransitionError } from "@/lib/enterprise/transitions";
import type { RunFailureReporter } from "@/lib/observability/run-failures";
import {
  driveRefundOwed,
  type RefundOwedMarker,
} from "@/lib/payments/operations/refund-owed";
import {
  PARKED_MAX_DAYS,
  PARKED_MOVE_SELECT,
  ParkedRefundHeldError,
  restoreFailedBefore,
  stampWholeRefunds,
  strikeForParkedMove,
  unplacedAfterMove,
} from "@/lib/booking/parked-booking";
import type { NoticeCopy, NoticeSide } from "@/lib/booking/outcome-notice-copy";
import {
  flushPlanSessionNotices,
  stagePlanSessionNotices,
  type StagedPlanSessionNotices,
} from "@/lib/booking/plan-session-notices";
import { SLOT_TRANSITION_TX_OPTIONS } from "@/lib/booking/slot-release";
import { transitionTrial } from "@/lib/booking/transitions";
import {
  AppointmentBusyError,
  withAppointmentLock,
} from "@/utils/appointmentlock";
import { softCancelTrialAppointmentInTx } from "./cancellation";

export const PARKED_TRIAL_REASON =
  "No new time was found within 7 days after this trial was moved";

/** Trials one run may end, and its page size; trials that wait or fail are paged past. */
const PARKED_TRIALS_PER_RUN = 25;

/** Read by the cohort and the idle probe, and repeated in the ending's compare-and-set. */
export function parkedTrialWhere(now: Date): Prisma.TrialWhereInput {
  return {
    status: TrialStatus.SCHEDULED,
    appointment: { AND: [unplacedAfterMove(), restoreFailedBefore(now)] },
  };
}

const PARKED_TRIAL_SELECT = {
  id: true,
  updatedAt: true,
  appointmentId: true,
  expertProfileId: true,
  expertProfile: {
    select: { userId: true, user: { select: { name: true } } },
  },
  learnerProfile: { select: { user: { select: { id: true, name: true } } } },
  mentorshipPlan: { select: { title: true } },
  appointment: { select: PARKED_MOVE_SELECT },
} satisfies Prisma.TrialSelect;
type ParkedTrial = Prisma.TrialGetPayload<{
  select: typeof PARKED_TRIAL_SELECT;
}>;

function endedCopy(
  side: NoticeSide,
  trial: ParkedTrial,
  paid: boolean,
): NoticeCopy {
  const { title } = trial.mentorshipPlan;
  const expert = trial.expertProfile.user.name ?? "the expert";
  const learner = trial.learnerProfile.user.name ?? "The learner";
  const learnerSide = side === "learner";
  return {
    subject: "A trial without a time has ended",
    lines: [
      learnerSide
        ? `Your trial of ${title} with ${expert} was moved and got no new time within ${PARKED_MAX_DAYS} days, so it has ended.`
        : `${learner}'s trial of ${title} was moved and got no new time within ${PARKED_MAX_DAYS} days, so it has ended.`,
      ...(paid
        ? [
            learnerSide
              ? "What you paid for it is refunded in full. You don't need to do anything."
              : "What the learner paid is refunded in full.",
          ]
        : []),
      learnerSide
        ? `You can book a trial with ${expert} again.`
        : "They can book a trial with you again.",
    ],
    actionLabel: learnerSide ? "Book a trial" : "Open the booking",
  };
}

type EndedTrial = {
  markers: RefundOwedMarker[];
  notices: StagedPlanSessionNotices;
};

async function endOne(
  trial: ParkedTrial,
  appointmentId: string,
  now: Date,
): Promise<EndedTrial> {
  return withAppointmentLock(appointmentId, () =>
    withSerializableRetry(() =>
      prisma.$transaction(
        async (tx) => {
          await transitionTrial(tx, {
            where: { id: trial.id },
            to: TrialStatus.CANCELLED,
            fromIn: [TrialStatus.SCHEDULED],
            whereAnd: parkedTrialWhere(now),
            data: { pendingPaymentUrl: null },
            reason: PARKED_TRIAL_REASON,
          });
          await softCancelTrialAppointmentInTx(tx, appointmentId);
          const markers = await stampWholeRefunds(tx, appointmentId, {
            // The trial cancel's own key, so the retry sweep finishes it the same way.
            keyOf: (paymentId) => `trial-cancel:${trial.id}:${paymentId}`,
            reason: "trial left without a time: automatic full refund",
          });
          await strikeForParkedMove(
            tx,
            trial.expertProfileId,
            trial.appointment,
          );
          const required = "CANCELLED_BY_STAFF" as const;
          const notices = await stagePlanSessionNotices(tx, {
            appointmentId,
            organizationId: trial.appointment?.organizationId ?? null,
            key: `trial-without-a-time:${trial.id}`,
            emailType: "TRIAL_WITHOUT_A_TIME",
            parties: [
              {
                userId: trial.learnerProfile.user.id,
                side: "learner",
                required,
              },
              { userId: trial.expertProfile.userId, side: "host", required },
            ],
            copyFor: (side) => endedCopy(side, trial, markers.length > 0),
            hrefFor: (side) =>
              side === "learner"
                ? `/explore/experts/${trial.expertProfileId}`
                : null,
          });
          return { markers, notices };
        },
        {
          ...SLOT_TRANSITION_TX_OPTIONS,
          isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        },
      ),
    ),
  );
}

/** The idle probe's question: is any trial past its 7 days without a time? */
export async function hasParkedTrial(
  db: PrismaLike,
  now: Date,
): Promise<boolean> {
  const trial = await db.trial.findFirst({
    where: parkedTrialWhere(now),
    select: { id: true },
  });
  return trial !== null;
}

/** The next page past `after`, in (updatedAt asc, id asc) order. */
function parkedTrialPage(
  now: Date,
  after: ParkedTrial | null,
): Promise<ParkedTrial[]> {
  const where = parkedTrialWhere(now);
  return prisma.trial.findMany({
    where: after
      ? {
          AND: [
            where,
            {
              OR: [
                { updatedAt: { gt: after.updatedAt } },
                { updatedAt: after.updatedAt, id: { gt: after.id } },
              ],
            },
          ],
        }
      : where,
    select: PARKED_TRIAL_SELECT,
    orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
    take: PARKED_TRIALS_PER_RUN,
  });
}

/**
 * Ends trials past their 7 days, oldest first, until the cap or the run's end. One another writer holds, or whose
 * payment owes a partial refund, waits, and is paged past so it never holds back a newer one.
 */
export async function endParkedTrials(opts: {
  now: Date;
  signal: AbortSignal;
  failures: RunFailureReporter;
}): Promise<{ ended: number; errors: string[] }> {
  const { now, signal } = opts;
  const run = { ended: 0, errors: [] as string[] };
  let after: ParkedTrial | null = null;
  while (run.ended < PARKED_TRIALS_PER_RUN && !signal.aborted) {
    const trials: ParkedTrial[] = await parkedTrialPage(now, after);
    for (const trial of trials) {
      if (signal.aborted || run.ended >= PARKED_TRIALS_PER_RUN) break;
      await settleOne(trial, now, run, opts.failures);
    }
    after = trials.at(-1) ?? null;
    if (!after || trials.length < PARKED_TRIALS_PER_RUN) break;
  }
  return run;
}

/** Ends one trial and sends what it owes; a trial that waits or fails leaves the run going. */
async function settleOne(
  trial: ParkedTrial,
  now: Date,
  run: { ended: number; errors: string[] },
  failures: RunFailureReporter,
): Promise<void> {
  if (!trial.appointmentId) return;
  try {
    const { markers, notices } = await endOne(trial, trial.appointmentId, now);
    run.ended += 1;
    for (const marker of markers) {
      const outcome = await driveRefundOwed(marker);
      // The marker is durable: `retry-auto-refunds` drives it again.
      if (outcome.kind === "failed") {
        failures.add("parked-trial-refund", outcome.error, {
          trialId: trial.id,
          paymentId: marker.paymentId,
        });
      }
    }
    await flushPlanSessionNotices(notices, "parked-trial", failures);
  } catch (error) {
    if (
      error instanceof IllegalTransitionError ||
      error instanceof AppointmentBusyError
    ) {
      return;
    }
    if (!(error instanceof ParkedRefundHeldError)) {
      failures.add("parked-trial-end", error, { trialId: trial.id });
    }
    run.errors.push(
      `Trial ${trial.id} without a time did not end: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
