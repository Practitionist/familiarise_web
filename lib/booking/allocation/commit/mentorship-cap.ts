// Debits an organisation-paid mentorship's programme cap per new occurrence,
// and settles any overage, inside the allocation transaction.

import { orgFundedLegsWhere } from "@/lib/payments/org-funded";
import { coveringSeatWhere } from "@/lib/payments/billing/covering-seat";
import { sessionsWithinLimit } from "@/lib/payments/billing/overage";
import {
  overageContextOf,
  programmeUseSelect,
} from "@/lib/payments/billing/overage-preview";
import {
  holdsPlanWeek,
  type EntitlementOccurrence,
} from "@/lib/booking/entitlement";
import { BookingRuleError } from "@/lib/booking/booking-rule-error";
import { longDay } from "@/lib/dashboard/org-commerce/days";
import { recordSystemErrorSafe } from "@/lib/enterprise/system-events";
import type { Tx } from "@/lib/prisma";
import { Prisma } from "@prisma/client";
import {
  ProgramAssignmentLimitError,
  recordBookingUtilization,
  reverseBookingUtilization,
  standingUses,
} from "@/lib/api/organizations/program-helpers";
import { WalletInsufficientFundsError } from "@/lib/api/organizations/wallet";
import type { PendingOverageNotification } from "@/lib/payments/billing/overage-settlement";

/**
 * For MENTORSHIP: debit `engagementsConsumed` per occurrence created in
 * this allocation batch against the learner's active org program
 * assignment. No-op unless the organisation's own money paid for it.
 * `BookingUtilization.appointmentIds` holds the OCCURRENCE ids here: the
 * engagement is the call, and the wrapper is one row for the whole plan.
 *
 * Past the limit, or when the organisation's wallet cannot pay for it, it throws the refusal the expert reads,
 * and the surrounding transaction rolls back the new slots.
 * Returns the member-due overage notice for the caller to send after commit.
 */
export async function recordMentorshipAllocationCap(
  tx: Tx,
  mentorshipId: string,
  learnerUserId: string,
  newOccurrenceIds: string[],
): Promise<PendingOverageNotification | null> {
  const mentorship = await tx.mentorship.findUnique({
    where: { id: mentorshipId },
    include: {
      mentorshipPlan: { select: { totalSessions: true, pricePaise: true } },
      appointment: {
        include: {
          // Who paid is read from the legs; retries chain off the first payment, so the earliest one is metered.
          payments: {
            where: { organizationId: { not: null }, ...orgFundedLegsWhere() },
            orderBy: { createdAt: "asc" },
            take: 1,
          },
          // A session that went back to the plan can be kept as a tombstone, so those are read too.
          occurrences: {
            select: {
              id: true,
              deletedAt: true,
              completionStatus: true,
              isTentative: true,
              startsAt: true,
              endsAt: true,
            },
          },
        },
      },
    },
  });
  if (!mentorship) return null;

  // Paid by the member (card, referral credit or nothing at all): the organisation's limit is not used.
  const orgPayment = mentorship.appointment?.payments[0];
  if (!orgPayment?.organizationId) return null;

  const existingUtil = await tx.bookingUtilization.findUnique({
    where: { paymentId: orgPayment.id },
    select: { id: true, appointmentIds: true },
  });
  const sessionPrice = mentorshipSessionPrice(mentorship, orgPayment);
  // Sessions that left the plan are settled on what counted them, whatever seat the learner has today.
  const idsToDebit = await substituteReplacedSessions(tx, {
    existingUtil,
    occurrences: mentorship.appointment?.occurrences ?? [],
    newOccurrenceIds,
    paymentId: orgPayment.id,
    sessionPricePaise: sessionPrice.unitPaise,
  });
  if (idsToDebit.length === 0) return null;

  const membership = await tx.orgMembership.findUnique({
    where: {
      userId_organizationId: {
        userId: learnerUserId,
        organizationId: orgPayment.organizationId,
      },
    },
  });
  if (membership?.status !== "ACTIVE") return null;

  // A session counts in the period it is placed in, whenever it takes place.
  const assignment = await tx.programAssignment.findFirst({
    where: coveringSeatWhere(
      {
        orgMembershipId: membership.id,
        organizationId: orgPayment.organizationId,
        planType: "MENTORSHIP",
      },
      new Date(),
    ),
    orderBy: { periodEnd: "desc" },
    select: { id: true, periodEnd: true, ...programmeUseSelect },
  });
  if (!assignment) return null;

  // A CREDIT_POOL draws its credit per session as sessions are booked; a
  // LICENSED_SEAT row carries the plan price once, on the first allocation.
  let priceAtBookingPaise = idsToDebit.length * sessionPrice.unitPaise;
  if (assignment.program?.type !== "CREDIT_POOL") {
    priceAtBookingPaise = existingUtil ? 0 : orgPayment.amountPaise;
  }

  try {
    const utilResult = await recordBookingUtilization(tx, {
      programAssignmentId: assignment.id,
      paymentId: orgPayment.id,
      engagementsConsumed: idsToDebit.length,
      priceAtBookingPaise,
      // The occurrence ids, so a session deleted and created again is counted once.
      appointmentIds: idsToDebit,
    });

    if (!utilResult?.wasOverage) return null;
    return await settleMentorshipAllocationOverage({
      tx,
      mentorshipId,
      sessionPrice,
      orgPayment,
      assignment,
      existingUtil,
      idsToDebit,
      utilResult,
      learnerUserId,
    });
  } catch (error) {
    if (error instanceof WalletInsufficientFundsError) {
      throw organisationPaymentRefusal();
    }
    if (!isLimitReached(error)) throw error;
    // What is left of the limit itself, whatever the programme does past it.
    const fit = sessionsWithinLimit(
      { ...overageContextOf(assignment, 0), overageBehavior: "BLOCK" },
      {
        sessionPricePaise: sessionPrice.unitPaise,
        sessions: idsToDebit.length,
      },
    );
    throw organisationLimitRefusal(assignment.periodEnd, (fit ?? 0) > 0);
  }
}

/** The programme blocks past its limit, or has charged the most it may this period. */
const isLimitReached = (error: unknown): boolean =>
  error instanceof ProgramAssignmentLimitError ||
  (error instanceof Error &&
    "code" in error &&
    error.code === "PROGRAM_CAP_EXHAUSTED");

/** What the expert reads when the organisation's wallet cannot pay for a session past the limit. It names no amount. */
const organisationPaymentRefusal = () =>
  new BookingRuleError(
    "ORGANISATION_PAYMENT_FAILED",
    "Nothing was saved. The payment for this session from the learner's organisation did not go through. Try again later, or ask the learner to contact their organisation.",
    402,
  );

/** What the expert reads. It names no amount or count, which are the organisation's. */
function organisationLimitRefusal(
  periodEnd: Date,
  someFit: boolean,
): BookingRuleError {
  const why = someFit
    ? "has too little of its limit left for all of these sessions. Set fewer now, and the rest once the limit is renewed or raised."
    : "has used up its limit for now. You can set these times once the limit is renewed or raised.";
  return new BookingRuleError(
    "PROGRAM_CAP_EXHAUSTED",
    `Nothing was saved. The learner's organisation ${why} The current period ends on ${longDay(periodEnd.toISOString())}.`,
    402,
  );
}

/**
 * A new session takes the use of a counted one that no longer stands on the plan, with no debit and no charge: its row
 * was deleted by a move, or the session went back to the plan (dropped, returned, missed or lost), which is when the
 * allocator lets another be placed (`holdsPlanWeek`). A use a refund gave back is not taken again. Sessions deleted
 * with nothing in their place give back the uses no refund has given back, and what the organisation was charged for
 * those past its limit; one that went back to the plan keeps its use until it is replaced. Returns the ids to debit.
 */
async function substituteReplacedSessions(
  tx: Tx,
  params: {
    existingUtil: { id: string; appointmentIds: string[] } | null;
    occurrences: (EntitlementOccurrence & { id: string })[];
    newOccurrenceIds: string[];
    paymentId: string;
    sessionPricePaise: number;
  },
): Promise<string[]> {
  const { existingUtil, occurrences, paymentId } = params;
  const tracked = existingUtil?.appointmentIds ?? [];
  const alreadyTracked = new Set(tracked);
  const incoming = params.newOccurrenceIds.filter(
    (id) => !alreadyTracked.has(id),
  );
  const present = new Set(occurrences.map((o) => o.id));
  const standing = new Set(occurrences.filter(holdsPlanWeek).map((o) => o.id));
  const deleted = tracked.filter((id) => !present.has(id));
  const backOnPlan = tracked.filter(
    (id) => present.has(id) && !standing.has(id),
  );
  if (!existingUtil || deleted.length + backOnPlan.length === 0) {
    return incoming;
  }

  const moved = deleted.slice(0, incoming.length);
  const stillStanding = tracked.length - deleted.length - backOnPlan.length;
  const freeUses =
    backOnPlan.length === 0
      ? 0
      : (await standingUses(tx, paymentId)) - stillStanding - moved.length;
  const replaced = new Set([
    ...moved,
    ...backOnPlan.slice(
      0,
      Math.max(0, Math.min(freeUses, incoming.length - moved.length)),
    ),
  ]);
  const replacements = incoming.slice(0, replaced.size);
  // Each stands where the session it replaces stood, so a batch's sessions stay together in the list.
  const kept = tracked.flatMap((id) => {
    if (replaced.has(id)) return replacements.splice(0, 1);
    return present.has(id) ? [id] : [];
  });
  await tx.bookingUtilization.update({
    where: { id: existingUtil.id },
    data: { appointmentIds: kept },
  });
  const removed = deleted.length - moved.length;
  if (removed > 0) {
    await reverseBookingUtilization(tx, {
      paymentId,
      engagementsToReverse: removed,
      standingSessions: stillStanding + moved.length,
      reason: "Mentorship sessions removed during re-allocation",
    });
    const { creditRemovedSessions } =
      await import("@/lib/payments/billing/removed-sessions");
    await creditRemovedSessions(tx, {
      bookingPaymentId: paymentId,
      bookingUtilizationId: existingUtil.id,
      removed,
      sessionsLeft: kept.length,
      sessionPricePaise: params.sessionPricePaise,
    });
  }
  return incoming.slice(replaced.size);
}

interface MentorshipSessionPrice {
  unitPaise: number;
  totalPlanSessions: number;
  basePaymentAmount: number;
}

/** One session's share of the plan payment, falling back to the plan's list price. */
export function mentorshipSessionPrice(
  mentorship: {
    sessionsTotal: number | null;
    mentorshipPlan: { totalSessions: number; pricePaise: number } | null;
  },
  orgPayment: { amountPaise: number; originalAmountPaise: number | null },
): MentorshipSessionPrice {
  const totalPlanSessions = Math.max(
    1,
    mentorship.sessionsTotal ?? mentorship.mentorshipPlan?.totalSessions ?? 1,
  );
  const basePaymentAmount =
    orgPayment.originalAmountPaise ?? orgPayment.amountPaise;
  let unitPaise = Math.round(basePaymentAmount / totalPlanSessions);
  const planPricePaise = mentorship.mentorshipPlan?.pricePaise ?? 0;
  if (unitPaise <= 0 && planPricePaise > 0) {
    unitPaise = Math.round(planPricePaise / totalPlanSessions);
  }
  return { unitPaise, totalPlanSessions, basePaymentAmount };
}

async function settleMentorshipAllocationOverage(params: {
  tx: Tx;
  mentorshipId: string;
  sessionPrice: MentorshipSessionPrice;
  orgPayment: {
    id: string;
    amountPaise: number;
    originalAmountPaise?: number | null;
    organizationId: string | null;
    paymentGateway?: Prisma.PaymentCreateInput["paymentGateway"] | null;
  };
  assignment: {
    id: string;
    program?: {
      type?: "LICENSED_SEAT" | "CREDIT_POOL" | null;
      licensedSeatConfig?: {
        priceCapPerEngagementPaise?: number | null;
      } | null;
    } | null;
  };
  existingUtil: { id: string } | null;
  idsToDebit: string[];
  utilResult: Awaited<ReturnType<typeof recordBookingUtilization>>;
  learnerUserId: string;
}): Promise<PendingOverageNotification | null> {
  const {
    tx,
    mentorshipId,
    sessionPrice,
    orgPayment,
    assignment,
    existingUtil,
    idsToDebit,
    utilResult,
    learnerUserId,
  } = params;
  if (!orgPayment.organizationId) return null;

  const {
    unitPaise: unitSessionPricePaise,
    totalPlanSessions,
    basePaymentAmount,
  } = sessionPrice;
  const programPriceCapPaise =
    assignment.program?.licensedSeatConfig?.priceCapPerEngagementPaise;
  if (unitSessionPricePaise <= 0 && (programPriceCapPaise ?? 0) <= 0) {
    await recordSystemErrorSafe({
      organizationId: orgPayment.organizationId,
      category: "OVERAGE_MENTORSHIP_NO_UNIT_PRICE",
      summary:
        "Mentorship overage allocation resolved zero unit session price with no program price cap",
      err: new Error(
        `OVERAGE_MENTORSHIP_NO_UNIT_PRICE for mentorship=${mentorshipId} payment=${orgPayment.id}`,
      ),
      db: tx,
      context: {
        mentorshipId,
        paymentId: orgPayment.id,
        programAssignmentId: assignment.id,
        basePaymentAmount,
        totalPlanSessions,
      },
    });
    return null;
  }

  const overageBookingPricePaise = idsToDebit.length * unitSessionPricePaise;
  const { recordOverageAtCheckout } =
    await import("@/lib/payments/billing/overage-settlement");
  const resolvedProgramType =
    assignment.program?.type ?? utilResult.programType ?? "LICENSED_SEAT";
  return recordOverageAtCheckout({
    tx,
    programAssignmentId: assignment.id,
    utilization: {
      programType: resolvedProgramType,
      engagementsConsumedDelta: utilResult.engagementsConsumedDelta,
      engagementsUsedAfter: utilResult.engagementsUsedAfter,
      consumedPaiseAfter: utilResult.consumedPaiseAfter,
      creditBudgetPaise: utilResult.creditBudgetPaise,
      usageLedgerEntryId: utilResult.usageLedgerEntryId,
    },
    bookingPricePaise: overageBookingPricePaise,
    priceExcludesGst: true,
    paymentId: orgPayment.id,
    userId: learnerUserId,
    organizationId: orgPayment.organizationId,
    paymentGateway: orgPayment.paymentGateway ?? "RAZORPAY",
    isLazyAllocation: existingUtil !== null,
  });
}
