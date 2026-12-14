/**
 * The consultant "Get paid" read (#1675 PR-Y2): payout accounts, tax info and
 * the requirements derived from them. The RSC page seeds it and the
 * `/api/consultant/payout-setup` route answers the client refetch with the
 * same function, so the two can never drift.
 *
 * Reads run one after another on the global client, never inside a
 * transaction — the pool is one connection per instance.
 */

import prisma from "@/lib/prisma";
import { ENABLE_LIVE_PAYOUTS } from "@/lib/feature-flags";
import { isRazorpayPayoutsConfigured } from "@/lib/payments/payouts/razorpay-payouts";
import {
  nameReviewNote,
  payoutEligibilityReason,
  payoutRequirements,
  type PayoutEligibilityReason,
  type PayoutRequirements,
} from "@/lib/payments/payouts/payout-requirements";
import { PAYOUT_CONSTANTS } from "@/lib/payments/payouts/constants";
import { outstandingClawbackPaise } from "@/lib/payments/payouts/clawback-recovery";
import { sumPaise } from "@/lib/payments/utils/money";
import { EarningStatus, type Prisma } from "@prisma/client";

/**
 * What is read of the consultant's own payout account to build their view. The bank's registered
 * name, the score and the ₹1 proof are read only so `expertAccountView` can word the account's
 * state; they never reach the expert. Never the RazorpayX contact or fund account ids either.
 */
export const PAYOUT_ACCOUNT_READ = {
  id: true,
  provider: true,
  accountType: true,
  accountHolderName: true,
  bankName: true,
  accountNumberLast4: true,
  ifscCode: true,
  upiId: true,
  isVerified: true,
  nameCheck: true,
  isDefault: true,
  createdAt: true,
  bankRegisteredName: true,
  nameMatchScore: true,
  fundAccountValidationId: true,
  // Whether the expert's own cheque or statement is on the account's case yet, as the
  // administrator's decision requires: a staff upload does not count.
  expertProfile: { select: { userId: true } },
  nameEvidenceCase: {
    select: {
      attachments: {
        where: { completedAt: { not: null }, deletedAt: null },
        select: { uploadedById: true },
      },
    },
  },
} as const;

/**
 * The account as its expert sees it: the masked tail, the IFSC, the UPI id, the flags and why a held
 * account waits. A ₹1-proven account's holder name came from the bank, so only a typed one is shown.
 */
export function expertAccountView(
  row: Prisma.PayoutAccountGetPayload<{ select: typeof PAYOUT_ACCOUNT_READ }>,
) {
  const {
    bankRegisteredName: _bankName,
    nameMatchScore: _score,
    fundAccountValidationId,
    accountHolderName,
    nameEvidenceCase,
    expertProfile,
    ...shown
  } = row;
  return {
    ...shown,
    accountHolderName: fundAccountValidationId ? null : accountHolderName,
    nameReview: nameReviewNote({
      ...row,
      documentSent: (nameEvidenceCase?.attachments ?? []).some(
        (file) => file.uploadedById === expertProfile.userId,
      ),
    }),
  };
}

export type ExpertPayoutAccount = ReturnType<typeof expertAccountView>;

/** Mirrors the shape `GET /api/consultant/tax-info` answers with. */
const TAX_INFO_SELECT = {
  panLast4: true,
  panHolderName: true,
  isPanVerified: true,
  gstin: true,
  isGstinVerified: true,
  country: true,
  isIndianResident: true,
  taxEntityType: true,
} as const;

export type ConsultantPayoutSetup = Awaited<
  ReturnType<typeof readConsultantPayoutSetup>
>;

/** The three inputs `payoutRequirements` needs, read in sequence; a caller
 * that already counted the earnings passes the count and saves the query. */
async function readRequirementInputs(
  consultantProfileId: string,
  known: { earningsCount?: number } = {},
) {
  const taxInfo = await prisma.expertTaxInfo.findUnique({
    where: { expertProfileId: consultantProfileId },
    select: TAX_INFO_SELECT,
  });
  const defaultAccount = await prisma.payoutAccount.findFirst({
    where: { expertProfileId: consultantProfileId, isDefault: true },
    select: {
      isVerified: true,
      nameCheck: true,
      payoutsAllowedFromAt: true,
      payoutsFrozenAt: true,
    },
  });
  const earningsCount =
    known.earningsCount ??
    (await prisma.expertEarnings.count({
      where: { expertProfileId: consultantProfileId },
    }));
  return { taxInfo, defaultAccount, earningsCount };
}

export async function readPayoutRequirements(
  consultantProfileId: string,
  known: { earningsCount?: number } = {},
): Promise<PayoutRequirements> {
  const inputs = await readRequirementInputs(consultantProfileId, known);
  return payoutRequirements({
    expertProfileId: consultantProfileId,
    ...inputs,
    isIndianResident: inputs.taxInfo?.isIndianResident ?? true,
    livePayoutsEnabled: ENABLE_LIVE_PAYOUTS,
  });
}

export async function readConsultantPayoutSetup(consultantProfileId: string) {
  const inputs = await readRequirementInputs(consultantProfileId);
  const profile = await prisma.expertProfile.findUnique({
    where: { id: consultantProfileId },
    select: {
      msmeStatus: true,
      udyamNumber: true,
      writtenAgreementWithFamiliarise: true,
      payoutAccounts: {
        select: PAYOUT_ACCOUNT_READ,
        orderBy: { createdAt: "desc" },
      },
    },
    relationLoadStrategy: "join",
  });
  const readyAgg = await prisma.expertEarnings.aggregate({
    where: {
      expertProfileId: consultantProfileId,
      status: EarningStatus.READY,
      payoutId: null,
    },
    _sum: { expertSharePaise: true, refundedSharePaise: true },
  });

  const { taxInfo, defaultAccount, earningsCount } = inputs;
  const isIndianResident = taxInfo?.isIndianResident ?? true;
  const readyAmount =
    sumPaise(readyAgg._sum.expertSharePaise) -
    sumPaise(readyAgg._sum.refundedSharePaise);
  const outstandingClawback = await outstandingClawbackPaise(prisma, {
    rail: "CONSULTANT",
    expertProfileId: consultantProfileId,
  });
  const eligibilityReason: PayoutEligibilityReason | null =
    payoutEligibilityReason({
      livePayoutsEnabled: ENABLE_LIVE_PAYOUTS,
      isIndianResident,
      defaultAccount,
      readyAmount,
      minimumAmount: PAYOUT_CONSTANTS.MINIMUM_PAYOUT_AMOUNT,
      outstandingClawbackPaise: outstandingClawback,
      clawbackPausePaise: PAYOUT_CONSTANTS.CLAWBACK_RECOVERY_PAUSE_PAISE,
    });

  return {
    accounts: (profile?.payoutAccounts ?? []).map(expertAccountView),
    taxInfo: {
      hasTaxInfo: taxInfo !== null,
      panMasked: taxInfo?.panLast4 ? `XXXXXX${taxInfo.panLast4}` : null,
      panHolderName: taxInfo?.panHolderName ?? null,
      isPanVerified: taxInfo?.isPanVerified ?? false,
      gstin: taxInfo?.gstin ?? null,
      isGstinVerified: taxInfo?.isGstinVerified ?? false,
      country: taxInfo?.country ?? "IN",
      isIndianResident,
      taxEntityType: taxInfo?.taxEntityType ?? null,
      msmeStatus: profile?.msmeStatus ?? "NONE",
      udyamNumber: profile?.udyamNumber ?? null,
      msmeWrittenAgreement: profile?.writtenAgreementWithFamiliarise ?? false,
    },
    requirements: payoutRequirements({
      expertProfileId: consultantProfileId,
      taxInfo,
      defaultAccount,
      earningsCount,
      isIndianResident,
      livePayoutsEnabled: ENABLE_LIVE_PAYOUTS,
    }),
    eligibilityReason,
    readyAmount,
    minimumAmount: PAYOUT_CONSTANTS.MINIMUM_PAYOUT_AMOUNT,
    livePayoutsEnabled: ENABLE_LIVE_PAYOUTS,
    razorpayConfigured: isRazorpayPayoutsConfigured(),
  };
}
