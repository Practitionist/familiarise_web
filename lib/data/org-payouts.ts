/**
 * What the Payouts pages read beside the lists: one payout with who prepared it
 * and what this viewer may do, and what a payout prepared now would hold.
 */
import type { OrgRole } from "@prisma/client";

import prisma from "@/lib/prisma";
import { AUDIT_ACTIONS } from "@/lib/enterprise/audit-actions";
import { hasOrgPermission } from "@/lib/auth/org-permissions";
import {
  classifySelfApproval,
  PAYOUT_APPROVERS,
  payoutPreparer,
} from "@/lib/enterprise/org-payout-approval";
import { clawbackRecoveredPaise } from "@/lib/payments/payouts/clawback-recovery";
import { recentOrgPayoutPaise } from "@/lib/payments/payouts/org-payout-approvals";
import { readPayoutControls } from "@/lib/payments/payouts/payout-controls";
import {
  orgPayoutPlatformReview,
  payoutAccountChangedAt,
  payoutAccountHold,
} from "@/lib/payments/payouts/payout-requirements";
import { withSettlementCurrency } from "@/lib/payments/settlement-currency";
import { sumPaise } from "@/lib/payments/utils/money";
import { NO_MONEY_OWED_PAYMENT } from "@/scripts/earnings/release-earnings";

const ACCOUNT = {
  bankName: true,
  accountNumberLast4: true,
  status: true,
  payoutsAllowedFromAt: true,
  payoutsFrozenAt: true,
} as const;

/**
 * How the viewer approves: with one press, by typing the organisation's web
 * address, or not at all because someone else has to.
 */
export type PayoutApproval =
  | { how: "press" }
  | { how: "type-address" }
  | { how: "someone-else"; names: string[] };

/** Why a payout failed, for the ones the organisation can do something about. */
function failedBecause(reason: string | null) {
  if (reason?.startsWith("PAYOUT_ACCOUNT_CHANGED")) return "account-changed";
  if (reason?.startsWith("PAYOUT_ACCOUNT_")) return "account";
  return "other";
}

export async function readOrgPayout(
  orgId: string,
  payoutId: string,
  viewer: { id: string; role: OrgRole },
) {
  const [row, account] = await Promise.all([
    prisma.organizationPayout.findFirst({
      relationLoadStrategy: "join",
      where: { id: payoutId, organizationId: orgId },
      select: {
        id: true,
        status: true,
        amountPaise: true,
        grossRevenuePaise: true,
        platformFeePaise: true,
        refundsPaise: true,
        netPayoutPaise: true,
        tdsAmountPaise: true,
        periodStart: true,
        periodEnd: true,
        createdAt: true,
        processedAt: true,
        failedAt: true,
        failureReason: true,
        orgApprovedBy: true,
        platformApprovalRequiredAt: true,
        platformHeldAt: true,
        _count: { select: { earnings: true } },
      },
    }),
    prisma.organizationPayoutAccount.findUnique({
      where: { organizationId: orgId },
      select: ACCOUNT,
    }),
  ]);
  if (!row) return null;
  const { _count, failureReason, orgApprovedBy, ...payout } = row;

  const waiting =
    payout.status === "PENDING" && payout.platformApprovalRequiredAt === null;
  const approves = waiting && hasOrgPermission(viewer, "payouts.approve");
  const [preparerId, approver, clawback, self, recentPaise] = await Promise.all(
    [
      payoutPreparer(prisma, { orgId, payoutId }),
      orgApprovedBy
        ? prisma.user.findUnique({
            where: { id: orgApprovedBy },
            select: { name: true },
          })
        : null,
      clawbackRecoveredPaise(prisma, payoutId),
      approves
        ? classifySelfApproval(prisma, {
            orgId,
            payoutId,
            actorOrgMembershipId: viewer.id,
          })
        : null,
      waiting
        ? recentOrgPayoutPaise(prisma, { id: payoutId, organizationId: orgId })
        : 0,
    ],
  );
  const [preparer, others] = await Promise.all([
    preparerId
      ? prisma.orgMembership.findFirst({
          where: { id: preparerId, organizationId: orgId },
          select: { user: { select: { name: true } } },
        })
      : null,
    self === "second-approver-required"
      ? prisma.orgMembership.findMany({
          where: { ...PAYOUT_APPROVERS(orgId), id: { not: viewer.id } },
          select: { user: { select: { name: true } } },
          orderBy: { createdAt: "asc" },
        })
      : [],
  ]);

  let approval: PayoutApproval | null = null;
  if (self === "not-self") approval = { how: "press" };
  else if (self === "self-allowed") approval = { how: "type-address" };
  else if (self === "second-approver-required") {
    approval = {
      how: "someone-else",
      names: others.flatMap((o) => (o.user.name ? [o.user.name] : [])),
    };
  }

  // The account row is edited in place, so an account changed after this
  // payout was prepared is a different one, and a send to it is refused.
  const changedAt = account ? payoutAccountChangedAt(account) : null;
  const accountChanged =
    changedAt !== null && changedAt > payout.createdAt.getTime();

  return {
    ...withSettlementCurrency(payout),
    bookings: _count.earnings,
    clawbackRecoveredPaise: clawback,
    /** Null when Familiarise's own run prepared it. */
    preparedBy: preparerId
      ? {
          name: preparer?.user.name ?? "a colleague",
          you: preparerId === viewer.id,
        }
      : null,
    approvedBy: approver?.name ?? null,
    bank:
      account && !accountChanged
        ? { name: account.bankName, last4: account.accountNumberLast4 }
        : null,
    accountChanged,
    failedBecause:
      payout.status === "FAILED" ? failedBecause(failureReason) : null,
    approval,
    /** Why Familiarise checks it too once the organisation approves it; null when it doesn't. */
    needsFamiliarise: waiting
      ? orgPayoutPlatformReview(payout, account, recentPaise)
      : null,
    canCancel:
      payout.status === "PENDING" &&
      payout.platformHeldAt === null &&
      hasOrgPermission(viewer, "payouts.manage"),
  };
}

/** What a payout prepared now would gather, and what would refuse it. */
export async function readPayoutReadiness(orgId: string) {
  const [ready, account, controls] = await Promise.all([
    prisma.organizationEarnings.aggregate({
      where: {
        organizationId: orgId,
        status: "READY",
        orgPayoutId: null,
        payment: NO_MONEY_OWED_PAYMENT,
      },
      _sum: { orgSharePaise: true, refundedAmountPaise: true },
      _count: true,
      _min: { createdAt: true },
    }),
    prisma.organizationPayoutAccount.findUnique({
      where: { organizationId: orgId },
      select: ACCOUNT,
    }),
    readPayoutControls(prisma),
  ]);
  const hold = account ? payoutAccountHold(account) : null;
  return {
    amountPaise:
      sumPaise(ready._sum.orgSharePaise) -
      sumPaise(ready._sum.refundedAmountPaise),
    bookings: ready._count,
    /** The oldest one's date: a payout starting here leaves none behind. */
    from: ready._min.createdAt,
    account: account && {
      name: account.bankName,
      last4: account.accountNumberLast4,
      status: account.status,
      stopped: hold === "PAYOUT_ACCOUNT_FROZEN",
      waitsUntil:
        hold === "PAYOUT_ACCOUNT_COOLING_OFF"
          ? account.payoutsAllowedFromAt
          : null,
    },
    /** Familiarise has paused every payout. */
    paused: controls.payoutsStopped,
  };
}

/** The bank account's last change, for the owner deciding whether to stop payouts. */
export async function readPayoutAccountChange(orgId: string) {
  const account = await prisma.organizationPayoutAccount.findUnique({
    where: { organizationId: orgId },
    select: { accountNumberLast4: true, payoutsFrozenAt: true },
  });
  const [change, sums] = await Promise.all([
    account
      ? prisma.orgAuditLog.findFirst({
          where: {
            organizationId: orgId,
            category: "PAYOUT",
            action: {
              in: [
                AUDIT_ACTIONS.PAYOUT.PAYOUT_ACCOUNT_CREATED,
                AUDIT_ACTIONS.PAYOUT.PAYOUT_ACCOUNT_UPDATED,
              ],
            },
            // Only a submission of bank details carries these; a check or a stop
            // of the same account does not.
            details: {
              path: ["accountLast4"],
              equals: account.accountNumberLast4,
            },
          },
          orderBy: { createdAt: "desc" },
          select: { createdAt: true, actorOrgMembershipId: true },
        })
      : null,
    prisma.organizationPayout.groupBy({
      by: ["status"],
      where: {
        organizationId: orgId,
        status: { in: ["PENDING", "APPROVED", "PROCESSING"] },
      },
      _sum: { amountPaise: true },
    }),
  ]);
  const actor = change?.actorOrgMembershipId
    ? await prisma.orgMembership.findFirst({
        where: { id: change.actorOrgMembershipId, organizationId: orgId },
        select: { user: { select: { name: true } } },
      })
    : null;
  const paise = (statuses: string[]) =>
    sums
      .filter((s) => statuses.includes(s.status))
      .reduce((total, s) => total + sumPaise(s._sum.amountPaise), 0);
  return {
    account: account && {
      last4: account.accountNumberLast4,
      changedAt: change?.createdAt ?? null,
      changedBy: actor?.user.name ?? null,
      stopped: account.payoutsFrozenAt !== null,
    },
    /** Still here: stopping keeps it from being sent. */
    waitingPaise: paise(["PENDING", "APPROVED"]),
    /** Already with the bank: stopping can't bring it back. */
    sentPaise: paise(["PROCESSING"]),
  };
}
