/**
 * One payout, as the expert it pays reads it: the TDS walk, the status
 * timeline, the UTR once COMPLETED and the earnings it settled.
 *
 * The expert profile id is in the payout's WHERE (and the earnings'), so a
 * payout of another expert reads as null. The page binds the profile to the
 * session first (requirePersonalProfileAccess).
 */

import type {
  GatewayPayoutStatus,
  PayoutMethod,
  PayoutStatus,
} from "@prisma/client";
import prisma from "@/lib/prisma";
import { toPlain } from "@/lib/data/serialize";
import {
  processingPayoutStage,
  sanitizePayoutFailure,
  shownToExpert,
  withSubmittedFlag,
  type ProcessingPayoutStage,
} from "@/lib/dashboard/earnings-state";
import {
  RECOVERY_RELEASING_STATUSES,
  clawbackRecoveredPaise,
} from "@/lib/payments/payouts/clawback-recovery";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";
import { PAYOUT_FAILURE_FACTS_SELECT } from "@/lib/payments/payouts/payout-service";
import { readPayoutControls } from "@/lib/payments/payouts/payout-controls";
import { payoutFailureLines } from "@/lib/data/payout-failure-lines";
import {
  earlierAccountOf,
  failedForPracticeMoney,
  PRACTICE_PAYOUT_WORDS,
} from "@/lib/dashboard/payout-failure-words";

/** A classified failed or returned payout's approved line, or a practice payout's; nothing more is read for any other payout. */
async function detailFailureLine(
  expertProfileId: string,
  payout: {
    id: string;
    status: PayoutStatus;
    failureClass: string | null;
    failureReason: string | null;
    sentFundAccountId: string | null;
    payoutAccount: {
      isDefault: boolean;
      accountNumberLast4: string | null;
    } | null;
  },
): Promise<string | null> {
  if (
    payout.status === "FAILED" &&
    failedForPracticeMoney(payout.failureReason)
  ) {
    return PRACTICE_PAYOUT_WORDS;
  }
  if (
    (payout.status !== "FAILED" && payout.status !== "REVERSED") ||
    (payout.failureClass !== "BAD_ACCOUNT" &&
      payout.failureClass !== "TRANSIENT" &&
      !earlierAccountOf(payout))
  ) {
    return null;
  }
  const row = await prisma.expertPayout.findUnique({
    where: { id: payout.id },
    select: {
      id: true,
      status: true,
      amountPaise: true,
      processedAt: true,
      failureReason: true,
      ...PAYOUT_FAILURE_FACTS_SELECT,
      expertProfile: { select: { payoutsPausedAt: true } },
    },
    relationLoadStrategy: "join",
  });
  if (!row) return null;
  const paused =
    row.expertProfile.payoutsPausedAt !== null ||
    (await readPayoutControls(prisma)).payoutsStopped;
  const lines = await payoutFailureLines(
    prisma,
    expertProfileId,
    [row],
    paused,
  );
  return lines.get(row.id) ?? null;
}

export interface PayoutTimelineStep {
  label: string;
  at: Date | null;
}

export interface ExpertPayoutDetail {
  id: string;
  status: PayoutStatus;
  method: PayoutMethod;
  currency: string;
  amountPaise: number;
  tdsPaise: number;
  tdsRateBps: number | null;
  tdsFinancialYear: string | null;
  /** An earlier payout's clawback netted from this one; 0 when none stands. */
  recoveredPaise: number;
  netPaise: number;
  /** Set only for a COMPLETED payout. */
  utr: string | null;
  /** Set when it was sent to an account the expert has since replaced or removed. */
  earlierAccount: { last4: string | null } | null;
  /** The gateway holds the payout; a PROCESSING one without it is only claimed for sending. */
  submitted: boolean;
  /** RazorpayX's own last status for the payout; null until it answers. */
  gatewayStatus: GatewayPayoutStatus | null;
  /** Plain words, never the gateway's raw text. */
  failure: string | null;
  /** The approved line for a failure RazorpayX classified; null keeps the generic words. */
  failureLine: string | null;
  /** 1 for a minted payout, 2 or 3 for a retry. */
  attempt: number;
  createdAt: Date;
  processedAt: Date | null;
  timeline: PayoutTimelineStep[];
  earnings: {
    id: string;
    paymentDate: Date;
    offering: string;
    grossPaise: number;
    sharePaise: number;
  }[];
}

const planTitle = { select: { title: true } } as const;

const FINAL_STEP: Partial<Record<PayoutStatus, string>> = {
  COMPLETED: "Paid",
  FAILED: "Failed",
  CANCELLED: "Cancelled",
  REVERSED: "Returned by your bank",
};

/** A PROCESSING payout's last step; one RazorpayX holds for approval or its queue ends at "Approved". */
const PROCESSING_STEP: Record<ProcessingPayoutStage, string | null> = {
  APPROVED: null,
  PROCESSING: "Sent to your bank",
  SENDING: "Being sent",
};

export async function readExpertPayoutDetail(args: {
  payoutId: string;
  expertProfileId: string;
}): Promise<ExpertPayoutDetail | null> {
  const { payoutId, expertProfileId } = args;
  const row = await prisma.expertPayout.findFirst({
    relationLoadStrategy: "join",
    where: { id: payoutId, expertProfileId },
    select: {
      id: true,
      status: true,
      method: true,
      amountPaise: true,
      tdsAmountPaise: true,
      netAmountPaise: true,
      tdsRateAppliedBps: true,
      tdsFinancialYear: true,
      gatewayUtr: true,
      sentFundAccountId: true,
      payoutAccount: { select: { isDefault: true, accountNumberLast4: true } },
      providerPayoutId: true,
      gatewayStatus: true,
      gatewayStatusAt: true,
      failureReason: true,
      failureClass: true,
      attempt: true,
      createdAt: true,
      approvedAt: true,
      processedAt: true,
      updatedAt: true,
      earnings: {
        where: { expertProfileId },
        orderBy: { createdAt: "asc" },
        select: {
          id: true,
          grossAmountPaise: true,
          expertSharePaise: true,
          payment: {
            select: {
              createdAt: true,
              capturedAt: true,
              description: true,
              appointment: {
                select: {
                  consultation: {
                    select: { consultationPlan: planTitle },
                  },
                  mentorship: {
                    select: { mentorshipPlan: planTitle },
                  },
                  webinar: { select: { webinarPlan: planTitle } },
                  class: { select: { classPlan: planTitle } },
                  trial: { select: { mentorshipPlan: planTitle } },
                },
              },
            },
          },
        },
      },
    },
  });
  if (!row) return null;
  const payout = shownToExpert(withSubmittedFlag(row));
  const recoveredPaise = RECOVERY_RELEASING_STATUSES.includes(payout.status)
    ? 0
    : await clawbackRecoveredPaise(prisma, payout.id);

  const stage =
    payout.status === "PROCESSING" ? processingPayoutStage(payout) : null;
  const timeline: PayoutTimelineStep[] = [
    { label: "Queued", at: payout.createdAt },
  ];
  if (payout.approvedAt) {
    timeline.push({ label: "Approved", at: payout.approvedAt });
  }
  const final = stage ? PROCESSING_STEP[stage] : FINAL_STEP[payout.status];
  // RazorpayX's report dates "sent"; a status read stores it without touching updatedAt.
  const reportedSent = stage === "PROCESSING" && payout.gatewayStatus !== null;
  if (final) {
    timeline.push({
      label: final,
      at:
        payout.processedAt ??
        (reportedSent ? payout.gatewayStatusAt : null) ??
        payout.updatedAt,
    });
  }

  return toPlain({
    id: payout.id,
    status: payout.status,
    method: payout.method,
    currency: SETTLEMENT_CURRENCY,
    amountPaise: payout.amountPaise,
    tdsPaise: payout.tdsAmountPaise,
    tdsRateBps: payout.tdsRateAppliedBps,
    tdsFinancialYear: payout.tdsFinancialYear,
    recoveredPaise,
    netPaise:
      payout.netAmountPaise ??
      payout.amountPaise - payout.tdsAmountPaise - recoveredPaise,
    utr: payout.status === "COMPLETED" ? payout.gatewayUtr : null,
    earlierAccount: earlierAccountOf(payout),
    submitted: payout.submitted,
    gatewayStatus: payout.gatewayStatus,
    failure:
      payout.status === "FAILED"
        ? sanitizePayoutFailure(payout.failureReason)
        : null,
    failureLine: await detailFailureLine(expertProfileId, payout),
    attempt: payout.attempt,
    createdAt: payout.createdAt,
    processedAt: payout.processedAt,
    timeline,
    earnings: payout.earnings.map((e) => {
      const a = e.payment.appointment;
      return {
        id: e.id,
        paymentDate: e.payment.capturedAt ?? e.payment.createdAt,
        offering:
          a?.consultation?.consultationPlan?.title ??
          a?.mentorship?.mentorshipPlan?.title ??
          a?.webinar?.webinarPlan?.title ??
          a?.class?.classPlan?.title ??
          a?.trial?.mentorshipPlan?.title ??
          e.payment.description ??
          "Payment",
        grossPaise: e.grossAmountPaise,
        sharePaise: e.expertSharePaise,
      };
    }),
  });
}
