/**
 * Changing how an organisation pays. The account row is locked first, so a
 * booking, top-up, invoice or contract that commits before the switch is counted
 * and one that commits after it re-reads the new way of paying and refuses.
 * Money owed either way keeps the old way in place.
 */
import type { FundingSource, Prisma } from "@prisma/client";

import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import { RELEASED_PARTICIPANT_STATUSES } from "@/lib/booking/participants";
import {
  fundingBlockersText,
  type FundingBlocker,
} from "@/lib/enterprise/funding-blockers";
import { outstandingPaiseByInvoice } from "@/lib/payments/billing/org-invoice-settlement";
import { BOOKING_FROZEN_DISPUTE_WHERE } from "@/lib/payments/dispute-status";
import {
  fundingSourceChangedError,
  readUnbilledAccrualPaise,
} from "@/lib/payments/checkout/org-funding";
import { readWalletDebt } from "@/lib/payments/ledger/wallet-debt";
import { sumPaise } from "@/lib/payments/utils/money";
import { isWalletFrozen } from "@/lib/payments/wallet-freeze";
import type { PrismaLike, Tx } from "@/lib/prisma";

/** A top-up whose order is still being made may be paid after this long at most. */
const ORDER_MINT_WINDOW_MS = 15 * 60 * 1000;

/** Member overage states that can still restore a base onto a wallet booking, or carve it back out. */
const WALLET_RESTORABLE_OVERAGE_STATUSES = ["PENDING", "FAILED"] as const;

export interface FundingAccount {
  id: string;
  ownerOrgId: string;
  fundingSource: FundingSource;
  walletBalancePaise: number | null;
}

/**
 * Locks the account against every writer that changes or references it. Read the
 * row, and whatever may block the switch, only after this in the same transaction.
 */
export async function lockBillingAccount(
  tx: Pick<Tx, "$queryRaw">,
  billingAccountId: string,
): Promise<void> {
  await tx.$queryRaw`SELECT "id" FROM "BillingAccount" WHERE "id" = ${billingAccountId}::uuid FOR UPDATE`;
}

/**
 * Whether the account still pays by `expected`, held until this transaction ends:
 * a switch waits for it, or it waits for the switch and reads the new value.
 */
export async function holdFundingSource(
  tx: Pick<Tx, "$queryRaw">,
  billingAccountId: string,
  expected: FundingSource,
): Promise<boolean> {
  const rows = await tx.$queryRaw<{ fundingSource: string }[]>`
    SELECT "fundingSource"::text AS "fundingSource" FROM "BillingAccount"
    WHERE "id" = ${billingAccountId}::uuid FOR SHARE`;
  return rows[0]?.fundingSource === expected;
}

/**
 * Refuses an organisation-funded booking whose account changed how it pays since
 * it was priced. Runs inside the Serializable booking transaction: a wallet
 * booking only reads, because its debit writes the row and conflicts with a
 * switch, while a share lock would make two such bookings wait on each other.
 */
export async function assertFundingSourceHeld(
  tx: Pick<Tx, "$queryRaw" | "billingAccount">,
  booking: { billingAccountId: string | null; fundingSource: FundingSource },
): Promise<void> {
  const { billingAccountId, fundingSource } = booking;
  if (!billingAccountId) throw fundingSourceChangedError();
  const held =
    fundingSource === "WALLET"
      ? (
          await tx.billingAccount.findUnique({
            where: { id: billingAccountId },
            select: { fundingSource: true },
          })
        )?.fundingSource === "WALLET"
      : await holdFundingSource(tx, billingAccountId, fundingSource);
  if (!held) throw fundingSourceChangedError();
}

/** Bookings the wallet paid for that aren't over: cancelling one still pays the wallet back. */
export function walletBookingsAheadWhere(
  billingAccountId: string,
  now: Date,
): Prisma.PaymentWhereInput {
  const waiting = {
    in: ["PENDING", "APPROVED"],
  } satisfies Prisma.EnumAppointmentStatusFilter;
  return {
    billingAccountId,
    paymentStatus: "SUCCEEDED",
    deletedAt: null,
    legs: { some: { source: "WALLET" } },
    // A seat given back has had its refund.
    appointmentParticipants: {
      none: { status: { in: RELEASED_PARTICIPANT_STATUSES } },
    },
    appointment: {
      deletedAt: null,
      OR: [
        {
          occurrences: {
            some: {
              deletedAt: null,
              hostCancelledAt: null,
              completionStatus: "SCHEDULED",
              endsAt: { gt: now },
            },
          },
        },
        {
          consultation: { status: waiting },
          occurrences: { none: { deletedAt: null } },
        },
        {
          mentorship: {
            status: waiting,
            OR: [{ planEndsAt: null }, { planEndsAt: { gt: now } }],
          },
        },
      ],
    },
  };
}

async function walletBlockers(
  db: PrismaLike,
  account: FundingAccount,
  now: Date,
): Promise<FundingBlocker[]> {
  const billingAccountId = account.id;
  const out: FundingBlocker[] = [];
  if ((account.walletBalancePaise ?? 0) !== 0) {
    out.push({
      code: "WALLET_BALANCE_NOT_EMPTY",
      amountPaise: account.walletBalancePaise ?? 0,
    });
  }
  const topUps = await db.walletTopUp.findMany({
    where: {
      billingAccountId,
      OR: [
        { status: "PENDING", gatewayOrderId: { not: null } },
        {
          status: "PENDING",
          orderMintClaimedAt: {
            gte: new Date(now.getTime() - ORDER_MINT_WINDOW_MS),
          },
        },
        // Captured, and neither added to the wallet nor sent back to the card.
        {
          status: { in: ["PENDING", "FAILED"] },
          capturedAt: { not: null },
          captureRefundedAt: null,
        },
      ],
    },
    select: { amountPaise: true },
  });
  if (topUps.length > 0) {
    out.push({
      code: "WALLET_TOP_UP_PENDING",
      count: topUps.length,
      amountPaise: topUps.reduce((sum, t) => sum + sumPaise(t.amountPaise), 0),
    });
  }
  // A loss would be owed by a wallet that only a top-up can settle.
  const disputed = await db.dispute.findMany({
    where: {
      organizationId: account.ownerOrgId,
      walletTopUpId: { not: null },
      ...BOOKING_FROZEN_DISPUTE_WHERE,
    },
    select: { amountPaise: true },
  });
  if (disputed.length > 0) {
    out.push({
      code: "WALLET_TOP_UP_DISPUTED",
      amountPaise: disputed.reduce((sum, d) => sum + d.amountPaise, 0),
    });
  }
  const { totalPaise: shortfall } = await readWalletDebt(
    db,
    account.ownerOrgId,
  );
  if (shortfall > 0) {
    out.push({ code: "WALLET_SHORTFALL_OPEN", amountPaise: shortfall });
  }
  const overages = await db.overageEvent.count({
    where: {
      overageBehavior: "CHARGE_MEMBER",
      chargeStatus: { in: [...WALLET_RESTORABLE_OVERAGE_STATUSES] },
      payment: {
        parentPayment: {
          billingAccountId,
          legs: { some: { source: "WALLET" } },
        },
      },
    },
  });
  if (overages > 0) {
    out.push({ code: "WALLET_OVERAGE_UNSETTLED", count: overages });
  }
  const walletPaid = {
    billingAccountId,
    legs: { some: { source: "WALLET" } },
  } satisfies Prisma.PaymentWhereInput;
  const refunds =
    (await db.refund.count({
      where: {
        deletedAt: null,
        payment: walletPaid,
        OR: [{ status: "PENDING" }, { status: "SUCCEEDED", cascadedAt: null }],
      },
    })) +
    (await db.payment.count({
      where: { ...walletPaid, refundOwedPaise: { gt: 0 } },
    }));
  if (refunds > 0) out.push({ code: "WALLET_REFUND_PENDING", count: refunds });
  const ahead = await db.payment.count({
    where: walletBookingsAheadWhere(billingAccountId, now),
  });
  if (ahead > 0) out.push({ code: "WALLET_SESSIONS_AHEAD", count: ahead });
  if (await isWalletFrozen(db, billingAccountId)) {
    out.push({ code: "WALLET_FROZEN" });
  }
  return out;
}

/** What an organisation billed after the fact still owes, invoiced or not. */
async function owedBlockers(
  db: PrismaLike,
  organizationId: string,
): Promise<FundingBlocker[]> {
  const out: FundingBlocker[] = [];
  const invoices = await db.organizationInvoice.findMany({
    where: { organizationId, status: { in: ["DRAFT", "ISSUED", "OVERDUE"] } },
    select: { id: true, status: true, totalPaise: true },
  });
  const unpaid = invoices.filter((i) => i.status !== "DRAFT");
  if (unpaid.length > 0) {
    const owed = await outstandingPaiseByInvoice(db, unpaid);
    out.push({
      code: "INVOICE_UNPAID",
      count: unpaid.length,
      amountPaise: [...owed.values()].reduce((sum, p) => sum + p, 0),
    });
  }
  const drafts = invoices.length - unpaid.length;
  if (drafts > 0) out.push({ code: "INVOICE_DRAFT", count: drafts });
  const unbilled = await readUnbilledAccrualPaise(db, organizationId);
  if (unbilled > 0) {
    out.push({ code: "CHARGES_NOT_INVOICED", amountPaise: unbilled });
  }
  const extra = await db.overageEvent.count({
    where: {
      chargeStatus: { in: ["PENDING", "ACCRUED"] },
      programAssignment: { program: { contract: { organizationId } } },
    },
  });
  if (extra > 0) out.push({ code: "EXTRA_SESSIONS_OPEN", count: extra });
  return out;
}

/** The licence itself: a contract still billing, or a started period no invoice covers. */
async function licenceBlockers(
  db: PrismaLike,
  billingAccountId: string,
  now: Date,
): Promise<FundingBlocker[]> {
  const subscription = await db.billingSubscription.findUnique({
    where: { billingAccountId },
    select: {
      contractId: true,
      currentCycleStart: true,
      endsAt: true,
      contract: { select: { status: true, effectiveTo: true } },
    },
  });
  if (!subscription) return [];
  const { contract, contractId, currentCycleStart } = subscription;
  if (contract.status === "DRAFT" || contract.status === "ACTIVE") {
    return [{ code: "LICENCE_IN_FORCE" }];
  }
  const ended = subscription.endsAt ?? contract.effectiveTo ?? now;
  if (currentCycleStart >= ended) return [];
  const invoiced = await db.organizationInvoice.count({
    where: {
      contractId,
      status: { notIn: ["VOID", "CANCELLED"] },
      billingCycleStart: { gte: currentCycleStart },
    },
  });
  return invoiced > 0 ? [] : [{ code: "LICENCE_PERIOD_NOT_INVOICED" }];
}

/**
 * A licence charges nothing per booking, so nothing without a fee may carry over
 * to it. An earlier licence is judged by the door that sets up the new one.
 */
async function toLicenceBlockers(
  db: PrismaLike,
  billingAccountId: string,
): Promise<FundingBlocker[]> {
  const contracts = await db.contract.count({
    where: { billingAccountId, status: { in: ["DRAFT", "ACTIVE"] } },
  });
  return contracts > 0 ? [{ code: "CONTRACT_OPEN", count: contracts }] : [];
}

/** Everything open that keeps the account on its present way of paying. */
export async function leavingBlockers(
  db: PrismaLike,
  account: FundingAccount,
  now: Date = new Date(),
): Promise<FundingBlocker[]> {
  switch (account.fundingSource) {
    case "WALLET":
      return walletBlockers(db, account, now);
    case "INVOICE":
      return owedBlockers(db, account.ownerOrgId);
    case "LICENSE":
      return [
        ...(await licenceBlockers(db, account.id, now)),
        ...(await owedBlockers(db, account.ownerOrgId)),
      ];
    // Members paid by card, so the platform and the organisation owe each other nothing.
    case "PERSONAL":
      return [];
  }
}

/** What stops the account taking up `to`, whatever it leaves. */
async function joiningBlockers(
  db: PrismaLike,
  account: FundingAccount,
  to: FundingSource,
): Promise<FundingBlocker[]> {
  return to === "LICENSE" ? toLicenceBlockers(db, account.id) : [];
}

/** Refuses the switch while anything is open. Call it under `lockBillingAccount`. */
export async function assertFundingSwitchable(
  tx: Tx,
  account: FundingAccount,
  to: FundingSource,
): Promise<void> {
  const blockers = [
    ...(await leavingBlockers(tx, account)),
    ...(await joiningBlockers(tx, account, to)),
  ];
  if (blockers.length === 0) return;
  throw new OpsRefusal(
    blockers[0].code,
    `You can’t change how the organisation pays yet. ${fundingBlockersText(blockers)}`,
    409,
    { blockers },
  );
}

/**
 * The columns a switch writes. The balance is empty when leaving the wallet; on
 * any other way of paying it holds money a late refund returned, so it is kept.
 */
export function switchedFunding(
  account: FundingAccount,
  to: FundingSource,
): { fundingSource: FundingSource; walletBalancePaise: number | null } {
  if (to === "WALLET") {
    return {
      fundingSource: to,
      walletBalancePaise: account.walletBalancePaise ?? 0,
    };
  }
  return {
    fundingSource: to,
    walletBalancePaise:
      account.fundingSource === "WALLET" ? null : account.walletBalancePaise,
  };
}
