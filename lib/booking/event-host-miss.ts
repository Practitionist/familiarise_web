/**
 * What an expert's confirmed absence from a webinar or a trial does beside its refund: one strike per session, and a
 * free trial ends cancelled, so its learner may book this expert again. A paid trial keeps its status, because a
 * person decides its refund. A webinar's buyers may leave with a full refund while its host has 3 days to set a new
 * date. Classes, consultations and mentorships have rules of their own.
 */
import type { Prisma } from "@prisma/client";

import type { Tx } from "@/lib/prisma";
import { freeTrialPair } from "@/lib/trials/free-trial-pair";
import { getAppUrl } from "@/lib/url";
import { recordExpertStrike } from "./expert-reliability";
import { hadNewDate, newDateWindow } from "./misses";
import type { NoticeCopy, NoticeSide } from "./outcome-notice-copy";
import { readOverlappingOutages } from "./outage-windows";
import { liveLearnerSeat } from "./participants";
import {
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
          paymentId: true,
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
  },
): NoticeCopy {
  const { title, when, expertName, trialFreed } = args;
  if (side === "learner") {
    return {
      subject: "Your expert missed your trial",
      lines: [
        `It is confirmed that ${expertName} didn't join your ${when} trial of ${title}, so it is cancelled.`,
        `You can book another free trial with ${expertName}, or find another expert at ${getAppUrl()}${EXPERTS}.`,
      ],
      actionLabel: "Book another trial",
    };
  }
  return {
    subject: "Your missed session is confirmed",
    lines: [
      `It is confirmed that you didn't join your ${when} session of ${title}.`,
      ...(trialFreed
        ? ["The trial is cancelled, and the learner can book another one."]
        : []),
      RELIABILITY,
    ],
    actionLabel: "Open the booking",
  };
}

/**
 * Applies the absence in the transaction that confirmed it. Null, with nothing written, for any other session or
 * verdict, for one already applied, and during a declared outage, which is the platform's miss.
 */
export async function applyEventHostMissTx(
  tx: Tx,
  args: { occurrenceId: string; now: Date },
): Promise<StagedPlanSessionNotices | null> {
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
    !!trial &&
    trial.paymentId === null &&
    (await freeTrialPair(tx, trial.id, "expert no-show confirmed"));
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
  return await stagePlanSessionNotices(tx, {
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
      ...(trialFreed && trial.learnerProfile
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
          }),
    hrefFor: (side) =>
      side === "learner" && trial
        ? `${EXPERTS}/${event.expertProfileId}`
        : null,
  });
}
