/**
 * What an expert's confirmed absence from a webinar or a trial does: one strike per session, and a trial ends cancelled,
 * so its learner may book this expert again. A paid trial owes its full refund in the same commit. A webinar's buyers may leave with a full refund while its host has 3 days to set a new
 * date. Classes, consultations and mentorships have rules of their own.
 */
import type { Prisma } from "@prisma/client";

import type { Tx } from "@/lib/prisma";
import type { RunFailureReporter } from "@/lib/observability/run-failures";
import {
  driveRefundOwed,
  stampOwedOrHeld,
  type RefundOwedMarker,
} from "@/lib/payments/operations/refund-owed";
import { freeTrialPair } from "@/lib/trials/free-trial-pair";
import { getAppUrl } from "@/lib/url";
import { expertAbsentRefundKey } from "./expert-absent-refund";
import { recordExpertStrike } from "./expert-reliability";
import { hadNewDate, newDateWindow } from "./misses";
import type { NoticeCopy, NoticeSide } from "./outcome-notice-copy";
import { readOverlappingOutages } from "./outage-windows";
import { liveLearnerSeat } from "./participants";
import {
  flushPlanSessionNotices,
  reportPlanSessionFailure,
  stagePlanSessionNotices,
  type StagedPlanSessionNotices,
} from "./plan-session-notices";

/** One marker per session whose absence was applied; it is never pruned (`system-event-retention.ts`). */
export const EVENT_HOST_MISS_PREFIX = "event-host-miss:";

const EXPERTS = "/explore/experts";

const EVENT_MISS_SELECT = {
  id: true,
  appointmentId: true,
  startsAt: true,
  endsAt: true,
  completionStatus: true,
  outcome: true,
  outcomeConfirmedAt: true,
  appointment: {
    select: {
      organizationId: true,
      payments: {
        where: { paymentStatus: "SUCCEEDED", deletedAt: null },
        select: { id: true },
        take: 1,
      },
      webinar: {
        select: {
          webinarPlan: {
            select: {
              title: true,
              expertProfileId: true,
              expertProfile: {
                select: { userId: true, user: { select: { name: true } } },
              },
            },
          },
        },
      },
      trial: {
        select: {
          id: true,
          expertProfileId: true,
          expertProfile: {
            select: { userId: true, user: { select: { name: true } } },
          },
          learnerProfile: { select: { userId: true } },
          mentorshipPlan: { select: { title: true } },
        },
      },
    },
  },
} satisfies Prisma.AppointmentOccurrenceSelect;

const RELIABILITY =
  "The miss is added to your reliability record, which only you and our team see.";

interface MissedWebinarWords {
  title: string;
  when: string;
  expertName: string;
  /** The last moment to set a new date and its latest start, in words; null when the new date was the one missed. */
  window: { offerBy: string; latestStart: string } | null;
}

/** The host's 3 days for a new date and the buyer's two choices, or that everyone is refunded. */
function webinarCopyOf(side: NoticeSide, args: MissedWebinarWords): NoticeCopy {
  const { title, when, expertName, window } = args;
  if (side === "learner") {
    return {
      subject: "Your expert missed your webinar",
      lines: [
        `It is confirmed that ${expertName} didn't join your ${when} webinar ${title}.`,
        ...(window
          ? [
              "You can leave now, and whatever was paid for your seat is refunded in full.",
              `Or keep your seat: ${expertName} has until ${window.offerBy} to set a new date. You can still leave with a full refund until the new webinar starts, and without a new date every seat is refunded automatically.`,
            ]
          : [
              "It was already the new date, so whatever was paid for your seat is refunded in full. You don't need to do anything.",
            ]),
      ],
      actionLabel: "Open the booking",
    };
  }
  return {
    subject: "Your missed session is confirmed",
    lines: [
      `It is confirmed that you didn't join your ${when} webinar ${title}.`,
      window
        ? `Set a new date by ${window.offerBy}; it can start up to ${window.latestStart}. Until it starts, anyone who bought a seat may leave with a full refund. Without a new date in time, every seat is refunded automatically.`
        : "It was already the new date, so every seat is refunded in full.",
      RELIABILITY,
    ],
    actionLabel: window ? "Set a new date" : "Open the booking",
  };
}

function trialCopyOf(
  side: NoticeSide,
  args: {
    title: string;
    when: string;
    expertName: string;
    trialFreed: boolean;
    paid: boolean;
  },
): NoticeCopy {
  const { title, when, expertName, trialFreed, paid } = args;
  if (side === "learner") {
    return {
      subject: "Your expert missed your trial",
      lines: [
        `It is confirmed that ${expertName} didn't join your ${when} trial of ${title}${trialFreed ? ", so it is cancelled" : ""}.`,
        ...(paid
          ? [
              "What you paid for it is refunded in full. You don't need to do anything.",
            ]
          : []),
        ...(trialFreed
          ? [
              `You can book another ${paid ? "" : "free "}trial with ${expertName}, or find another expert at ${getAppUrl()}${EXPERTS}.`,
            ]
          : []),
      ],
      actionLabel: trialFreed ? "Book another trial" : "Find an expert",
    };
  }
  return {
    subject: "Your missed session is confirmed",
    lines: [
      `It is confirmed that you didn't join your ${when} session of ${title}.`,
      ...(trialFreed
        ? ["The trial is cancelled, and the learner can book another one."]
        : []),
      ...(paid ? ["What the learner paid is refunded in full."] : []),
      RELIABILITY,
    ],
    actionLabel: "Open the booking",
  };
}

/** What the absence committed: the notices to send and a paid trial's refund to drive. */
export interface EventHostMissApplied {
  notices: StagedPlanSessionNotices;
  refund: RefundOwedMarker | null;
}

/**
 * Owes a paid trial's full refund on the caller's transaction and settles its session with it. While another door's owed
 * refund holds the payment, the session stays on the needs-human list for the rest.
 */
async function oweTrialRefundTx(
  tx: Tx,
  args: { occurrenceId: string; paymentId: string; now: Date },
): Promise<RefundOwedMarker | null> {
  const { occurrenceId, paymentId, now } = args;
  const marker: RefundOwedMarker = {
    paymentId,
    amountPaise: null,
    key: expertAbsentRefundKey(occurrenceId, paymentId),
    reason: "expert missed the paid trial",
  };
  if (await stampOwedOrHeld(tx, marker)) return null;
  await tx.appointmentOccurrence.updateMany({
    where: {
      id: occurrenceId,
      completionStatus: "VOIDED",
      seatsSettledAt: null,
    },
    data: { seatsSettledAt: now },
  });
  return marker;
}

/**
 * Applies the absence in the transaction that confirmed it. Null, with nothing written, for any other session or
 * verdict, for one already applied, and during a declared outage, which is the platform's miss.
 */
export async function applyEventHostMissTx(
  tx: Tx,
  args: { occurrenceId: string; now: Date },
): Promise<EventHostMissApplied | null> {
  const occ = await tx.appointmentOccurrence.findUnique({
    where: { id: args.occurrenceId },
    select: EVENT_MISS_SELECT,
  });
  if (
    occ?.completionStatus !== "VOIDED" ||
    occ.outcome !== "HOST_ABSENT" ||
    !occ.outcomeConfirmedAt
  ) {
    return null;
  }
  const { webinar, trial, organizationId } = occ.appointment;
  const event = trial
    ? {
        title: trial.mentorshipPlan.title,
        expertProfileId: trial.expertProfileId,
        expertProfile: trial.expertProfile,
      }
    : webinar?.webinarPlan;
  if (!event?.expertProfileId) return null;
  const marker = `${EVENT_HOST_MISS_PREFIX}${occ.id}`;
  const applied = await tx.systemEvent.findFirst({
    where: { correlationId: marker },
    select: { id: true },
  });
  if (applied || (await readOverlappingOutages(tx, [occ])).length > 0) {
    return null;
  }
  await recordExpertStrike(tx, {
    expertProfileId: event.expertProfileId,
    cause: "EXPERT_NO_SHOW",
    appointmentId: occ.appointmentId,
    occurrenceIds: [occ.id],
    organizationId,
  });
  await tx.systemEvent.create({
    data: {
      organizationId,
      category: "BOOKING",
      severity: "INFO",
      message: "Expert absence applied",
      context: { appointmentId: occ.appointmentId, occurrenceId: occ.id },
      correlationId: marker,
    },
  });
  const trialFreed =
    !!trial && (await freeTrialPair(tx, trial.id, "expert no-show confirmed"));
  const payment = trial ? occ.appointment.payments[0] : undefined;
  const refund = payment
    ? await oweTrialRefundTx(tx, {
        occurrenceId: occ.id,
        paymentId: payment.id,
        now: args.now,
      })
    : null;
  const expertUserId = event.expertProfile?.userId;
  const expertName = event.expertProfile?.user.name ?? "The expert";
  const seats = webinar
    ? await tx.appointmentParticipant.findMany({
        where: { appointmentId: occ.appointmentId, ...liveLearnerSeat() },
        select: { userId: true },
      })
    : [];
  const window =
    webinar && !(await hadNewDate(tx, occ.appointmentId))
      ? newDateWindow(occ.outcomeConfirmedAt)
      : null;
  const required = "NO_SHOW_CONFIRMED" as const;
  const notices = await stagePlanSessionNotices(tx, {
    appointmentId: occ.appointmentId,
    organizationId,
    key: marker,
    emailType: "PLAN_SESSION_MISSED",
    parties: [
      ...seats.map(({ userId }) => ({
        userId,
        side: "learner" as const,
        required,
      })),
      ...(trial?.learnerProfile && (trialFreed || payment)
        ? [
            {
              userId: trial.learnerProfile.userId,
              side: "learner" as const,
              required,
            },
          ]
        : []),
      ...(expertUserId
        ? [{ userId: expertUserId, side: "host" as const, required }]
        : []),
    ],
    copyFor: (side, when) =>
      webinar
        ? webinarCopyOf(side, {
            title: event.title,
            when: when(occ.startsAt),
            expertName,
            window: window && {
              offerBy: when(window.offerBy),
              latestStart: when(window.latestStart),
            },
          })
        : trialCopyOf(side, {
            title: event.title,
            when: when(occ.startsAt),
            expertName,
            trialFreed,
            paid: !!payment,
          }),
    hrefFor: (side) =>
      side === "learner" && trial
        ? `${EXPERTS}/${event.expertProfileId}`
        : null,
  });
  return { notices, refund };
}

/** After the confirming commit: drives a paid trial's refund (a failure stays on its marker for the retry sweep), then attempts the notices. */
export async function finishEventHostMiss(
  applied: EventHostMissApplied | null,
  failures?: RunFailureReporter,
): Promise<void> {
  if (!applied) return;
  const { notices, refund } = applied;
  const outcome = refund && (await driveRefundOwed(refund));
  if (outcome?.kind === "failed") {
    reportPlanSessionFailure(
      failures,
      "event-host-miss.trial-refund",
      outcome.error,
      { paymentId: refund?.paymentId, key: refund?.key },
    );
  }
  await flushPlanSessionNotices(notices, "event-host-miss", failures);
}
