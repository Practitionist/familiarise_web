// Debits an org-sponsored subscription's programme cap per new occurrence,
// and settles any overage, inside the allocation transaction.

import { recordSystemErrorSafe } from "@/lib/enterprise/system-events";
import type { Tx } from "@/lib/prisma";
import { Prisma } from "@prisma/client";
import {
  recordBookingUtilization,
  reverseBookingUtilization,
} from "@/lib/api/organizations/program-helpers";
import type { PendingOverageNotification } from "@/lib/payments/billing/overage-settlement";

/**
 * For SUBSCRIPTION: debit `engagementsConsumed` per occurrence created in
 * this allocation batch against the consultee's active org program
 * assignment. No-op when the booking isn't org-sponsored. #1554 —
 * `BookingUtilization.appointmentIds` holds the OCCURRENCE ids here: the
 * engagement is the call, and the wrapper is one row for the whole plan.
 *
 * Throws `ProgramAssignmentLimitError` if the cap is BLOCK and would
 * be exceeded — the surrounding transaction rolls back the new slots.
 * Returns the member-due overage notice for the caller to send after commit.
 */
export async function recordSubscriptionAllocationCap(
  tx: Tx,
  subscriptionId: string,
  consulteeUserId: string,
  newOccurrenceIds: string[],
): Promise<PendingOverageNotification | null> {
  // Find the original signup Payment via the purchase wrapper (#1554).
  const subscription = await tx.mentorship.findUnique({
    where: { id: subscriptionId },
    include: {
      mentorshipPlan: { select: { totalSessions: true, pricePaise: true } },
      appointment: {
        include: {
          payment: true,
          occurrences: { where: { deletedAt: null }, select: { id: true } },
        },
      },
    },
  });
  if (!subscription) return null;

  // Schema declares Appointment.payment as Payment[] (one Appointment
  // can carry multiple Payments historically — refunds/retries chain
  // off the original). Pick the EARLIEST org-tagged one: an unordered
  // .find() over a retry chain debits whichever row the DB happened to
  // return first, landing utilization on the wrong ProgramAssignment cycle
  // (#1169 PR 1).
  const orgPayment = (subscription.appointment?.payment ?? [])
    .filter((p) => !!p.organizationId)
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())[0];

  if (!orgPayment || !orgPayment.organizationId) {
    // PERSONAL-funded subscription — no org cap to debit.
    return null;
  }

  const membership = await tx.membership.findUnique({
    where: {
      userId_organizationId: {
        userId: consulteeUserId,
        organizationId: orgPayment.organizationId,
      },
    },
  });
  if (membership?.status !== "ACTIVE") return null;

  // Re-resolve the active ProgramAssignment at allocation time.
  // Mirrors the resolver in lib/payments/checkout/org-funding.ts so the
  // same coverage filters apply (assignment ACTIVE, program ACTIVE,
  // contract ACTIVE, covers SUBSCRIPTION).
  const now = new Date();
  const assignment = await tx.programAssignment.findFirst({
    where: {
      membershipId: membership.id,
      // #1132 follow-up — checkout filters on status too; without it the
      // period window alone matched ROLLED / CLOSED / CANCELLED rows, so a
      // dead assignment inside its old window could still be debited by a
      // lazily-allocated subscription session.
      status: "ACTIVE",
      periodStart: { lte: now },
      periodEnd: { gte: now },
      program: {
        status: "ACTIVE",
        OR: [
          { coveredPlanTypes: { isEmpty: true } },
          { coveredPlanTypes: { has: "SUBSCRIPTION" } },
        ],
        contract: {
          organizationId: orgPayment.organizationId,
          status: "ACTIVE",
          effectiveFrom: { lte: now },
          OR: [{ effectiveTo: null }, { effectiveTo: { gte: now } }],
        },
      },
    },
    orderBy: { periodEnd: "desc" },
    select: {
      id: true,
      program: {
        select: {
          type: true,
          licensedSeatConfig: {
            select: { priceCapPerEngagementPaise: true },
          },
        },
      },
    },
  });
  if (!assignment) return null;

  const existingUtil = await tx.bookingUtilization.findUnique({
    where: { paymentId: orgPayment.id },
    select: { id: true, appointmentIds: true },
  });

  const idsToDebit = await substituteReplacedSessions(tx, {
    existingUtil,
    liveOccurrenceIds: (subscription.appointment?.occurrences ?? []).map(
      (o) => o.id,
    ),
    newOccurrenceIds,
    paymentId: orgPayment.id,
  });
  if (idsToDebit.length === 0) return null;

  const sessionPrice = subscriptionSessionPrice(subscription, orgPayment);
  // A CREDIT_POOL draws its credit per session as sessions are booked; a
  // LICENSED_SEAT row carries the plan price once, on the first allocation.
  let priceAtBookingPaise = idsToDebit.length * sessionPrice.unitPaise;
  if (assignment.program?.type !== "CREDIT_POOL") {
    priceAtBookingPaise = existingUtil ? 0 : orgPayment.amountPaise;
  }

  // Not captured here — this only runs from createAppointments, itself only
  // reachable via allocate()'s try, whose catch reports every error
  // reaching it (a ProgramAssignmentLimitError cap-exceeded included,
  // correctly classified as one of its modelled outcomes). A capture here
  // too would be a dupe, so this no longer needs its own try/catch.
  const utilResult = await recordBookingUtilization(tx, {
    programAssignmentId: assignment.id,
    paymentId: orgPayment.id,
    engagementsConsumed: idsToDebit.length,
    priceAtBookingPaise,
    // PR-1e (G3): pass the occurrence ids so re-allocation
    // (delete+recreate of the same call) can't double-debit. The
    // helper computes the set diff against
    // BookingUtilization.appointmentIds and increments only by the
    // genuinely-new ids.
    appointmentIds: idsToDebit,
  });

  if (!utilResult?.wasOverage) return null;
  return settleSubscriptionAllocationOverage({
    tx,
    mentorshipId: subscriptionId,
    sessionPrice,
    orgPayment,
    assignment,
    existingUtil,
    idsToDebit,
    utilResult,
    consulteeUserId,
  });
}

/**
 * Re-allocation deletes counted occurrences and recreates them with fresh ids.
 * Stale tracked ids (no longer live) are substituted 1:1 by incoming ids
 * without a debit, and sessions removed for good give their engagement back
 * through the ledger-derived reversal. Returns the ids still to debit.
 */
async function substituteReplacedSessions(
  tx: Tx,
  params: {
    existingUtil: { id: string; appointmentIds: string[] } | null;
    liveOccurrenceIds: string[];
    newOccurrenceIds: string[];
    paymentId: string;
  },
): Promise<string[]> {
  const tracked = params.existingUtil?.appointmentIds ?? [];
  const alreadyTracked = new Set(tracked);
  const incoming = params.newOccurrenceIds.filter(
    (id) => !alreadyTracked.has(id),
  );
  const liveIds = new Set(params.liveOccurrenceIds);
  const trackedLive = tracked.filter((id) => liveIds.has(id));
  const staleCount = tracked.length - trackedLive.length;
  if (!params.existingUtil || staleCount === 0) return incoming;

  const substituted = incoming.slice(0, staleCount);
  await tx.bookingUtilization.update({
    where: { id: params.existingUtil.id },
    data: { appointmentIds: [...trackedLive, ...substituted] },
  });
  const netRemoved = staleCount - substituted.length;
  if (netRemoved > 0) {
    await reverseBookingUtilization(tx, {
      paymentId: params.paymentId,
      engagementsToReverse: netRemoved,
      reason: "Subscription sessions removed during re-allocation",
    });
  }
  return incoming.slice(staleCount);
}

interface SubscriptionSessionPrice {
  unitPaise: number;
  totalPlanSessions: number;
  basePaymentAmount: number;
}

/** One session's share of the plan payment, falling back to the plan's list price. */
function subscriptionSessionPrice(
  subscription: {
    sessionsTotal: number | null;
    mentorshipPlan: { totalSessions: number; pricePaise: number } | null;
  },
  orgPayment: { amountPaise: number; originalAmountPaise: number | null },
): SubscriptionSessionPrice {
  const totalPlanSessions = Math.max(
    1,
    subscription.sessionsTotal ??
      subscription.mentorshipPlan?.totalSessions ??
      1,
  );
  const basePaymentAmount =
    orgPayment.originalAmountPaise ?? orgPayment.amountPaise;
  let unitPaise = Math.round(basePaymentAmount / totalPlanSessions);
  const planPricePaise = subscription.mentorshipPlan?.pricePaise ?? 0;
  if (unitPaise <= 0 && planPricePaise > 0) {
    unitPaise = Math.round(planPricePaise / totalPlanSessions);
  }
  return { unitPaise, totalPlanSessions, basePaymentAmount };
}

async function settleSubscriptionAllocationOverage(params: {
  tx: Tx;
  mentorshipId: string;
  sessionPrice: SubscriptionSessionPrice;
  orgPayment: {
    id: string;
    amountPaise: number;
    originalAmountPaise?: number | null;
    currency?: Prisma.PaymentCreateInput["currency"] | null;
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
  consulteeUserId: string;
}): Promise<PendingOverageNotification | null> {
  const {
    tx,
    mentorshipId: subscriptionId,
    sessionPrice,
    orgPayment,
    assignment,
    existingUtil,
    idsToDebit,
    utilResult,
    consulteeUserId,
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
      category: "OVERAGE_SUBSCRIPTION_NO_UNIT_PRICE",
      summary:
        "Subscription overage allocation resolved zero unit session price with no program price cap",
      err: new Error(
        `OVERAGE_SUBSCRIPTION_NO_UNIT_PRICE for subscription=${subscriptionId} payment=${orgPayment.id}`,
      ),
      db: tx,
      context: {
        mentorshipId: subscriptionId,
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
    currency: orgPayment.currency ?? "INR",
    paymentId: orgPayment.id,
    userId: consulteeUserId,
    organizationId: orgPayment.organizationId,
    paymentGateway: orgPayment.paymentGateway ?? "RAZORPAY",
    isLazyAllocation: existingUtil !== null,
  });
}
