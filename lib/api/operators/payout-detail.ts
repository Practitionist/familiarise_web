/**
 * One expert payout as the Payout page shows it: why it waits, where it goes,
 * what is in it and what the row proves about where the money is.
 */

import type { PayoutDetail } from "@/lib/backoffice/payout-detail-schema";
import { BOOKING_TITLE_SELECT, bookingRefOf } from "@/lib/data/booking-title";
import { clawbackRecoveredPaise } from "@/lib/payments/payouts/clawback-recovery";
import {
  dailyCapsCrossed,
  readPayoutControls,
} from "@/lib/payments/payouts/payout-controls";
import { payoutAccountChangedAt } from "@/lib/payments/payouts/payout-requirements";
import { readCompletedPayoutFacts } from "@/lib/payments/payouts/payout-risk-gates";
import prisma from "@/lib/prisma";
import { isId } from "@/schemas/common/id";

/** The most earnings one page reads; past it the page says how many more there are. */
const EARNINGS_READ_CAP = 500;

const iso = (at: Date | null | undefined) => at?.toISOString() ?? null;

const EARNING_SELECT = {
  id: true,
  expertSharePaise: true,
  refundedSharePaise: true,
  payment: {
    select: {
      id: true,
      createdAt: true,
      user: { select: { name: true } },
      appointment: { select: BOOKING_TITLE_SELECT },
      digitalProductPurchase: {
        select: { product: { select: { title: true } } },
      },
    },
  },
} as const;

/** The names on the account and on the PAN, sent only to a viewer who decides payouts. */
interface PayoutDetailViewer {
  seesNames: boolean;
}

export async function readPayoutDetail(
  payoutId: string,
  viewer: PayoutDetailViewer,
): Promise<PayoutDetail | null> {
  if (!isId(payoutId)) return null;
  const row = await prisma.expertPayout.findUnique({
    relationLoadStrategy: "join",
    where: { id: payoutId },
    select: {
      id: true,
      status: true,
      amountPaise: true,
      tdsAmountPaise: true,
      tdsCreditPaise: true,
      netAmountPaise: true,
      tdsDeductedAt: true,
      isInstant: true,
      holdGates: true,
      mustPayByAt: true,
      createdAt: true,
      approvedAt: true,
      approvedBy: true,
      dailyCapBypassedAt: true,
      dailyCapBypassedBy: true,
      processedAt: true,
      failedAt: true,
      failureReason: true,
      gatewayUtr: true,
      providerPayoutId: true,
      gatewayStatus: true,
      sendStartedAt: true,
      needsReconciliationAt: true,
      payoutAccount: {
        select: {
          bankName: true,
          accountNumberLast4: true,
          upiId: true,
          bankRegisteredName: true,
          payoutsAllowedFromAt: true,
          payoutsFrozenAt: true,
          isDefault: true,
        },
      },
      expertProfile: {
        select: {
          id: true,
          userId: true,
          payoutsPausedAt: true,
          user: { select: { name: true, email: true } },
          taxInfo: { select: { panHolderName: true } },
        },
      },
      earnings: {
        select: EARNING_SELECT,
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        take: EARNINGS_READ_CAP,
      },
      _count: { select: { earnings: true } },
    },
  });
  if (!row) return null;

  const deciders = [row.approvedBy, row.dailyCapBypassedBy].flatMap((id) =>
    id && isId(id) ? [id] : [],
  );
  const [recoveredPaise, before, controls, people, waiting] = await Promise.all(
    [
      clawbackRecoveredPaise(prisma, row.id),
      readCompletedPayoutFacts(prisma, row.expertProfile.id),
      readPayoutControls(prisma),
      prisma.user.findMany({
        where: { id: { in: deciders } },
        select: { id: true, name: true },
      }),
      prisma.expertEarnings.count({
        where: {
          releasedFromPayoutId: row.id,
          status: "READY",
          payoutId: null,
        },
      }),
    ],
  );
  /** Who decided it; null when the system did. */
  const decider = (userId: string | null) =>
    userId && isId(userId)
      ? (people.find((person) => person.id === userId)?.name ?? "A colleague")
      : null;
  // Only an approved payout nobody let over the limits waits for them.
  const dailyCaps =
    row.status === "APPROVED" && !row.dailyCapBypassedAt
      ? await dailyCapsCrossed(prisma, {
          expertProfileId: row.expertProfile.id,
          amountPaise: row.amountPaise,
          controls,
          now: new Date(),
        })
      : [];
  const { payoutAccount: account, expertProfile: expert } = row;
  const changedAt = account ? payoutAccountChangedAt(account) : null;

  return {
    id: row.id,
    status: row.status,
    amountPaise: row.amountPaise,
    recoveredPaise,
    tdsPaise: row.tdsAmountPaise,
    tdsCreditPaise: row.tdsCreditPaise,
    // Tax is worked out by the first send, so before that date there is no final figure.
    sentPaise: row.tdsDeductedAt ? row.netAmountPaise : null,
    isInstant: row.isInstant,
    holdGates: row.holdGates,
    autoApproveLimitPaise: controls.autoApproveLimitPaise,
    perPayoutCapPaise: controls.perPayoutCapPaise,
    payoutsStopped: controls.payoutsStopped,
    dailyCaps,
    dailyCapBypassedAt: iso(row.dailyCapBypassedAt),
    dailyCapBypassedBy: decider(row.dailyCapBypassedBy),
    mustPayByAt: iso(row.mustPayByAt),
    createdAt: row.createdAt.toISOString(),
    approvedAt: iso(row.approvedAt),
    approvedBy: row.approvedAt ? decider(row.approvedBy) : null,
    processedAt: iso(row.processedAt),
    failedAt: iso(row.failedAt),
    failureReason: row.failureReason,
    gatewayUtr: row.gatewayUtr,
    moneyWaiting: waiting > 0,
    gatewayPayoutId: row.providerPayoutId,
    gatewayStatus: row.gatewayStatus,
    sendStartedAt: iso(row.sendStartedAt),
    needsReconciliationAt: iso(row.needsReconciliationAt),
    account: account && {
      bankName: account.bankName,
      last4: account.accountNumberLast4,
      upiId: account.upiId,
      isCurrent: account.isDefault,
      changedAt: changedAt === null ? null : new Date(changedAt).toISOString(),
      frozenAt: iso(account.payoutsFrozenAt),
    },
    names: viewer.seesNames
      ? {
          atBank: account?.bankRegisteredName ?? null,
          onPan: expert.taxInfo?.panHolderName ?? null,
        }
      : null,
    expert: {
      profileId: expert.id,
      userId: expert.userId,
      name: expert.user.name,
      email: expert.user.email,
      pausedAt: iso(expert.payoutsPausedAt),
      paidBefore: before.completedPayouts,
      largestBeforePaise: before.largestCompletedPaise,
    },
    earnings: row.earnings.map((e) => ({
      id: e.id,
      paymentId: e.payment.id,
      paidAt: e.payment.createdAt.toISOString(),
      buyer: e.payment.user.name,
      booking: bookingRefOf(e.payment.appointment),
      productTitle: e.payment.digitalProductPurchase?.product.title ?? null,
      netPaise: e.expertSharePaise - e.refundedSharePaise,
    })),
    earningsTotal: row._count.earnings,
  };
}
