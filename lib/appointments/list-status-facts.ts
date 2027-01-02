import type { Prisma } from "@prisma/client";
import { mentorshipIsOver, type PlanEndShape } from "@/lib/booking/entitlement";

import type { BucketInput } from "./bucket";
import { openProposalTarget } from "./learner-affordances";
import { isSessionOnTheMove } from "./open-move";
import { isReleasedForReschedule } from "@/utils/scheduling-engine/types";
import { refundStillOwedPaise } from "./payment-display";
import { isUnpaidSeat } from "./status";
import { toDate, type AppointmentVM, type OccurrenceVM } from "./view-model";
import { moveSide } from "@/lib/appointments/move-side";

/**
 * Whether a hold's pay window is open at `now`: false only on evidence (a
 * lapsed payment, a passed deadline), undefined when the read does not say.
 */
export function holdOpenFrom(
  facts: Pick<AppointmentVM, "payDeadline" | "payLapsed">,
  now: Date,
): boolean | undefined {
  if (facts.payLapsed) return false;
  if (facts.payDeadline) return facts.payDeadline.getTime() > now.getTime();
  return undefined;
}

/** An unpaid pay link was minted at some point: the booking page and the lists read a history-less EXPIRED row by it. */
export function unpaidLinkSeen(
  payments: ReadonlyArray<{
    paymentStatus: string;
    expiresAt?: Date | string | null;
  }>,
): boolean {
  return payments.some((p) => p.paymentStatus !== "SUCCEEDED" && !!p.expiresAt);
}

/** The EXPIRED edge a list read selects, so its row ends for the reason its booking page gives. */
export const expiredEdgeInclude = {
  where: {
    entity: { in: ["CONSULTATION", "MENTORSHIP"] },
    toStatus: "EXPIRED",
  },
  orderBy: { createdAt: "desc" },
  take: 1,
  select: { fromStatus: true, toStatus: true, reason: true, createdAt: true },
} satisfies Prisma.Appointment$statusHistoryArgs;

/** The edge that cancelled a webinar or class; its reader turns the actor into a side before it leaves the server. */
export const eventCancelEdgeInclude = {
  where: { entity: { in: ["WEBINAR", "CLASS"] }, toStatus: "CANCELLED" },
  orderBy: { createdAt: "desc" },
  take: 1,
  select: {
    fromStatus: true,
    toStatus: true,
    reason: true,
    actorUserId: true,
    createdAt: true,
  },
} satisfies Prisma.Appointment$statusHistoryArgs;

/** A hold lapsed only on evidence: nothing paid, nothing payable open, and a payment that expired or failed. */
export function paymentsLapsed(
  payments: ReadonlyArray<{ paymentStatus: string }>,
): boolean {
  return (
    !payments.some(
      (p) => p.paymentStatus === "SUCCEEDED" || p.paymentStatus === "PENDING",
    ) &&
    payments.some(
      (p) => p.paymentStatus === "EXPIRED" || p.paymentStatus === "FAILED",
    )
  );
}

/** What a list row knows about payment and an open reschedule, for its status chip. */
export function listStatusFacts(
  appointment:
    | {
        id: string;
        payments?: ReadonlyArray<{
          paymentStatus: string;
          expiresAt?: Date | string | null;
          amountPaise?: number | string | bigint;
          currency?: string;
          /** Read with `legs`, which tell an organisation's payment apart. */
          refundOwedPaise?: number | string | bigint | null;
          paymentMethod?: string;
          legs?: ReadonlyArray<{ source: string }>;
          refunds?: ReadonlyArray<{
            amountPaise: number | string | bigint;
            updatedAt: Date | string;
          }>;
        }> | null;
        statusHistory?: ReadonlyArray<{
          fromStatus: string;
          toStatus: string;
          reason?: string | null;
          createdAt?: Date | string | null;
        }> | null;
        /** Stamped by the reader with `PARKED_SESSIONS_COUNT`. */
        parkedSessions?: number;
      }
    | null
    | undefined,
  occurrences: OccurrenceVM[],
  /** The list's side and the signed-in user, so an open move knows whose it is. */
  viewer?: { side: "EXPERT" | "REQUESTER"; userId?: string | null },
): Pick<
  AppointmentVM,
  | "paid"
  | "payDeadline"
  | "payLapsed"
  | "reschedule"
  | "refunded"
  | "refundOnItsWay"
  | "unpaidLinkSeen"
  | "history"
  | "parkedSessions"
> {
  const payments = appointment?.payments ?? [];
  const charged = payments.filter(
    (p) => p.paymentStatus === "SUCCEEDED" && Number(p.amountPaise ?? 0) > 0,
  );
  const landed = charged.flatMap((p) => p.refunds ?? []);
  const refundedPaise = landed.reduce((t, r) => t + Number(r.amountPaise), 0);
  const owedPaise = charged.reduce((total, p) => {
    const back = (p.refunds ?? []).reduce(
      (t, r) => t + Number(r.amountPaise),
      0,
    );
    return (
      total +
      refundStillOwedPaise(
        {
          legs: p.legs ?? [],
          paymentMethod: p.paymentMethod ?? "",
          amountPaise: p.amountPaise ?? 0,
          refundOwedPaise: p.refundOwedPaise,
        },
        back,
      )
    );
  }, 0);
  const refundedAt = landed
    .map((r) => toDate(r.updatedAt))
    .sort((a, b) => b.getTime() - a.getTime())[0];
  const open = payments
    .filter((p) => p.paymentStatus === "PENDING" && p.expiresAt)
    .map((p) => toDate(p.expiresAt!))
    .sort((a, b) => a.getTime() - b.getTime());
  const proposal = openProposalTarget([appointment])?.proposal;
  const original = occurrences.find((o) =>
    isSessionOnTheMove({ ...o, id: o.occurrenceId }, proposal),
  );
  // By the proposer's id once the session is known, else the list's own side.
  let mine: boolean | undefined;
  if (proposal && viewer) {
    mine = viewer.userId
      ? proposal.initiatedById === viewer.userId
      : moveSide(proposal.initiatorRole) === viewer.side;
  }
  return {
    refunded:
      refundedPaise > 0
        ? {
            paise: refundedPaise,
            paidPaise: charged.reduce((t, p) => t + Number(p.amountPaise), 0),
            currency: charged[0]?.currency ?? "INR",
            at: refundedAt ?? null,
          }
        : null,
    refundOnItsWay:
      owedPaise > 0
        ? { paise: owedPaise, currency: charged[0]?.currency ?? "INR" }
        : null,
    paid: payments.some((p) => p.paymentStatus === "SUCCEEDED"),
    // A read without payments says nothing: an unknown deadline is never a lapse.
    payDeadline: open[0] ?? (appointment?.payments ? null : undefined),
    payLapsed: paymentsLapsed(payments),
    unpaidLinkSeen: unpaidLinkSeen(payments),
    parkedSessions: appointment?.parkedSessions,
    history: appointment?.statusHistory
      ? appointment.statusHistory.map((e) => ({ ...e }))
      : undefined,
    reschedule: proposal
      ? {
          by: moveSide(proposal.initiatorRole),
          mine,
          // The client answers the expert's move; the expert answers any other.
          toAnswer: viewer
            ? (viewer.side === "EXPERT") !==
              (proposal.initiatorRole === "EXPERT")
            : undefined,
          proposedStartsAt: proposal.proposedTimes[0]?.startsAt ?? null,
          originalStartsAt: original?.startsAt ?? null,
          // Without the session, only an earlier build's move carries its parent's old status.
          releasedFirst: original
            ? isReleasedForReschedule(original)
            : !!proposal.originStatus,
          expiresAt: proposal.expiresAt,
        }
      : null,
  };
}

/**
 * A mentorship row's plan end has passed, as its booking page reads it;
 * undefined for other kinds and for a row whose end cannot be resolved.
 */
export function planEndedOf(
  sub:
    | (Omit<PlanEndShape, "mentorshipPlan"> & {
        mentorshipPlan: PlanEndShape["mentorshipPlan"] | null;
      })
    | null
    | undefined,
  now: Date,
): boolean | undefined {
  if (!sub) return undefined;
  const { mentorshipPlan } = sub;
  if (!sub.planEndsAt && !mentorshipPlan) return undefined;
  return mentorshipIsOver(
    { ...sub, mentorshipPlan: mentorshipPlan ?? { durationInMonths: 0 } },
    now,
  );
}

/** A trial's hold: its own due time, else its order's expiry, and whether it lapsed. */
export function trialHoldFacts(trial: {
  paymentDueAt?: Date | string | null;
  appointment?: Parameters<typeof listStatusFacts>[0];
}): Pick<
  AppointmentVM,
  "paid" | "payDeadline" | "payLapsed" | "parkedSessions" | "refundOnItsWay"
> {
  const facts = listStatusFacts(trial.appointment, []);
  return {
    paid: facts.paid,
    parkedSessions: facts.parkedSessions,
    refundOnItsWay: facts.refundOnItsWay,
    payDeadline: trial.paymentDueAt
      ? toDate(trial.paymentDueAt)
      : facts.payDeadline,
    payLapsed: facts.payLapsed,
  };
}

/**
 * Everything `deriveBucket` reads beyond status and sessions, from one booking's
 * facts. Every list and the detail page pass this, so a booking files in one tab
 * everywhere. A trial's hold is its window alone.
 */
export function bucketFactsOf(
  booking: {
    kind: string;
    source?: string | null;
    /** The viewer's own webinar or class seat, when they hold one. */
    seatStatus?: string | null;
    /** A mentorship's end and the sessions that can get a time now (`planStandingOf`). */
    plan?: Pick<BucketInput, "planEnded" | "sessionsToPlace">;
  },
  facts: Pick<AppointmentVM, "paid" | "payDeadline" | "payLapsed"> &
    Partial<Pick<AppointmentVM, "reschedule">>,
  now: Date,
): Omit<BucketInput, "status" | "occurrences" | "isUnscheduled"> {
  const holdOpen = holdOpenFrom(facts, now);
  if (booking.kind === "TRIAL") return { kind: booking.kind, now, holdOpen };
  return {
    kind: booking.kind,
    now,
    ...booking.plan,
    source: booking.source ?? null,
    holdOpen,
    paid: facts.paid,
    moving: !!facts.reschedule,
    moveToAnswer: facts.reschedule?.toAnswer,
    unpaidSeat: isUnpaidSeat({
      seatStatus: booking.seatStatus,
      paid: facts.paid,
    }),
  };
}
