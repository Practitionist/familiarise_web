/** The earnings read as the page holds it: one row per bucket and one completed payout. */
import type { EarningsResponse } from "../../app/dashboard/expert/[expertId]/(features)/earnings/EarningsBuckets";
import { sumEarningBuckets } from "../../lib/dashboard/earnings-state";

const AT = "2026-09-18T10:00:00Z";

type Earning = EarningsResponse["earnings"][number];
type Payout = EarningsResponse["payouts"][number];

export const earning = (
  id: string,
  status: Earning["status"],
  over: Partial<Earning> = {},
): Earning => ({
  id,
  expertProfileId: "cp_1",
  paymentId: `pay_${id}`,
  payoutId: null,
  grossAmountPaise: 100_000,
  platformFeePaise: 20_000,
  expertSharePaise: 80_000,
  refundedSharePaise: 0,
  role: "OWNER",
  shareBps: 10_000,
  status,
  holdUntilAt: "2026-09-25T09:12:00Z",
  paidAt: null,
  preHoldStatus: null,
  releasedFromPayoutId: null,
  holds: [],
  cycleOrdinal: null,
  createdAt: AT,
  updatedAt: AT,
  title: `Plan ${id}`,
  sponsorOrgName: null,
  practice: false,
  payment: {
    id: `pay_${id}`,
    amountPaise: 118_000,
    originalAmountPaise: 100_000,
    createdAt: AT,
    paymentMethod: "CARD",
    organizationId: null,
    organization: null,
    legs: [],
    appointment: null,
  },
  payout: null,
  ...over,
});

export const payout = (status: Payout["status"]): Payout => ({
  id: `po_${status}`,
  status,
  amountPaise: 80_000,
  tdsAmountPaise: 80,
  netAmountPaise: 79_920,
  recoveredPaise: 0,
  tdsRateAppliedBps: 10,
  tdsFinancialYear: "2026-27",
  processedAt: "2026-09-14T20:05:00Z",
  gatewayUtr: "UTR9",
  submitted: true,
  gatewayStatus: null,
  isInstant: false,
  failureReason: null,
  failureLine: null,
  earlierAccount: null,
  attempt: 1,
  mustPayByAt: null,
  createdAt: "2026-09-14T20:00:00Z",
});

export const data: EarningsResponse = {
  summary: {
    expertProfileId: "cp_1",
    totalEarnings: 0,
    pendingEarnings: 0,
    readyEarnings: 0,
    batchedEarnings: 0,
    paidEarnings: 0,
    heldEarnings: 0,
    pendingTrustEarnings: 0,
  },
  eligibility: {
    expertProfileId: "cp_1",
    isEligible: false,
    reason: "NO_ACCOUNT" as const,
    readyAmount: 75_000,
    minimumAmount: 50_000,
    hasPayoutAccount: false,
  },
  earnings: [
    earning("a", "READY", { refundedSharePaise: 5_000 }),
    earning("b", "PENDING", { sponsorOrgName: "Acme Corp" }),
    earning("c", "PAID", { payoutId: "po_COMPLETED" }),
  ],
  payouts: [payout("COMPLETED")],
  // The read's whole-account sums (Y-1's arithmetic run server-side).
  totals: sumEarningBuckets(
    [
      earning("a", "READY", { refundedSharePaise: 5_000 }),
      earning("b", "PENDING"),
      earning("c", "PAID"),
    ],
    [payout("COMPLETED")],
  ),
  pagination: { total: 3, limit: 200, offset: 0, hasMore: false },
  rowCounts: { AVAILABLE: 1, PENDING: 1, PAID_OUT: 1, REFUNDED: 0 },
  classPayPending: false,
  payoutsPaused: false,
  perPayoutCapPaise: null,
  nextBatchTakesPaise: null,
  owedPaise: 0,
  livePayoutsEnabled: false,
};
