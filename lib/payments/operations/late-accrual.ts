/**
 * Earnings written after the capture's own transaction can follow a refund, a held top-up or the booking's end.
 * In the transaction that writes them they take each of those as if they had been there, so the experts', co-hosts'
 * and host organisations' shares and the payment's ledger accounts end where earnings written at capture leave them.
 */
import type { Prisma } from "@prisma/client";

import type { Tx } from "@/lib/prisma";
import { topUpStatuses } from "@/lib/backoffice/needs-human";
import { holdsOfUnansweredShares } from "@/lib/backoffice/unrecorded-share";
import { stampTranchesOnCancel } from "@/lib/booking/mentorship-cycle";
import { splitOnSale, takenOffPaise } from "@/lib/payments/dispute-taken-twice";
import { postLedgerTxn, type Posting } from "@/lib/payments/ledger/post";
import { refundReversalBasis } from "@/lib/payments/ledger/refund-reversal-basis";
import { REFUNDABLE_BALANCE_SELECT } from "@/lib/payments/refundable-balance";
import { prorate } from "@/lib/payments/utils/money";
import { holdPaymentEarnings } from "@/lib/payments/payouts/payment-hold";
import { stampTrialEarningsOnCancel } from "@/lib/trials/cancellation";
import { stampTrialEarningsHold } from "@/lib/trials/earnings-hold";
import { dateClassSeatPay } from "@/lib/payments/payouts/class-seat-pay";
import { saleByValue } from "@/lib/payments/billing/plan-payers-read";
import { sharesAfterRefund } from "./goodwill-cost";
import { handTopUpCopy } from "./refund-owed";
import { PAYMENT_SHARES_INCLUDE, reverseShares } from "./share-reversal";

const SALE_INCLUDE = {
  ...PAYMENT_SHARES_INCLUDE,
  appointment: { select: { mentorshipId: true } },
  refunds: {
    where: { status: "SUCCEEDED", cascadedAt: { not: null }, deletedAt: null },
    orderBy: [{ cascadedAt: "asc" }, { id: "asc" }],
    select: {
      id: true,
      status: true,
      amountPaise: true,
      cascadedAt: true,
      deletedAt: true,
      dedupeKey: true,
      metadata: true,
      purpose: true,
      reason: true,
    },
  },
  disputes: {
    select: {
      ...REFUNDABLE_BALANCE_SELECT.disputes.select,
      id: true,
      decidedAt: true,
    },
  },
} satisfies Prisma.PaymentInclude;

const readSale = (tx: Tx, paymentId: string) =>
  tx.payment.findUniqueOrThrow({
    where: { id: paymentId },
    relationLoadStrategy: "join",
    include: SALE_INCLUDE,
  });

/**
 * One settled refund's part of the new shares. Its own journal put that part, and the discount it returned, on the
 * platform fee; this moves both to the accounts they belong to.
 */
async function takeRefundFromShares(
  tx: Tx,
  paymentId: string,
  index: number,
): Promise<void> {
  const sale = await readSale(tx, paymentId);
  const refund = sale.refunds[index];
  const earlier = { ...sale, refunds: sale.refunds.slice(0, index) };
  const { appliedPaise } = splitOnSale(
    sale.amountPaise,
    takenOffPaise(earlier),
    refund.amountPaise,
  );
  if (appliedPaise <= 0) return;
  const completes =
    earlier.refunds.reduce((sum, r) => sum + r.amountPaise, 0) + appliedPaise >=
    sale.amountPaise;
  const { reversedPaise } = sharesAfterRefund(earlier, refund, {
    paise: appliedPaise,
    completes,
  });
  const { appliedByEarning, appliedByOrgEarning } = await reverseShares(
    tx,
    sale,
    reversedPaise,
    {
      source: { cause: "REFUND", refundId: refund.id },
      refundId: refund.id,
      key: refund.id,
      amountPaise: appliedPaise,
      reason: refund.reason ?? "Refund settled before the earnings",
      byValue: sale.appointment?.mentorshipId
        ? await saleByValue(tx, sale)
        : null,
    },
  );
  const discountBackPaise =
    refund.purpose === "GOODWILL"
      ? 0
      : (
          await refundReversalBasis(
            tx,
            paymentId,
            (paise) => prorate(paise, appliedPaise, sale.amountPaise),
            completes,
          )
        ).discountBackPaise;
  const shares: Posting[] = [
    ...sale.earnings.map((e) => ({
      account: {
        kind: "EXPERT_PAYABLE" as const,
        expertProfileId: e.expertProfileId,
      },
      direction: "DEBIT" as const,
      amountPaise: appliedByEarning.get(e.id) ?? 0,
    })),
    ...sale.organizationEarnings.map((o) => ({
      account: {
        kind: "ORG_PAYABLE" as const,
        organizationId: o.organizationId,
      },
      direction: "DEBIT" as const,
      amountPaise: appliedByOrgEarning.get(o.id) ?? 0,
    })),
  ];
  const fee =
    discountBackPaise - shares.reduce((sum, p) => sum + p.amountPaise, 0);
  const postings = [
    ...shares,
    {
      account: { kind: "DISCOUNT" as const },
      direction: "CREDIT" as const,
      amountPaise: discountBackPaise,
    },
    {
      account: { kind: "PLATFORM_FEE" as const },
      direction: fee > 0 ? ("DEBIT" as const) : ("CREDIT" as const),
      amountPaise: Math.abs(fee),
    },
  ].filter((p) => p.amountPaise > 0);
  if (postings.length === 0) return;
  await postLedgerTxn(tx, {
    idempotencyKey: `refund-shares:${refund.id}`,
    kind: "REFUND",
    paymentId,
    postings,
  });
}

/** Runs once, in the transaction that just wrote the payment's first earnings. */
export async function settleLateAccrualTx(
  tx: Tx,
  paymentId: string,
): Promise<void> {
  // A credit seat's return never waits here: a credit sale writes its earnings inside checkout.
  for (const hold of await holdsOfUnansweredShares(tx, [paymentId])) {
    await holdPaymentEarnings(tx, [hold]);
  }
  const topUps = await topUpStatuses(tx, [paymentId]);
  for (const topUp of topUps.values()) {
    if (topUp.unpaid > 0) {
      await holdPaymentEarnings(tx, [
        {
          paymentId,
          sourceRef: topUp.ref,
          note: handTopUpCopy(topUp.unpaid, true),
        },
      ]);
    }
  }
  const { refunds } = await readSale(tx, paymentId);
  for (let index = 0; index < refunds.length; index++) {
    await takeRefundFromShares(tx, paymentId, index);
  }
  await dateSharesOfEndedBooking(tx, paymentId);
}

/** A plan's or a trial's shares wait for a date its end already gave; a refund still on its way dates them as it settles. */
async function dateSharesOfEndedBooking(
  tx: Tx,
  paymentId: string,
): Promise<void> {
  const payment = await tx.payment.findUniqueOrThrow({
    where: { id: paymentId },
    select: {
      refundOwedKey: true,
      refunds: { where: { status: "PENDING" }, select: { id: true } },
      appointment: {
        select: {
          id: true,
          classId: true,
          mentorship: { select: { status: true } },
          trial: { select: { status: true, completedAt: true } },
        },
      },
    },
  });
  const { mentorship, trial } = payment.appointment ?? {};
  if (trial?.completedAt) {
    await stampTrialEarningsHold(tx, paymentId, trial.completedAt);
  }
  // Sessions of the class may have been held before these shares were written. This transaction's snapshot can
  // predate the class lock it waited for: a verdict committed since then aborts it here for a fresh read.
  if (payment.appointment?.classId) {
    await tx.$queryRaw`SELECT id FROM "AppointmentOccurrence" WHERE "appointmentId" = ${payment.appointment.id}::uuid ORDER BY id FOR SHARE`;
    await dateClassSeatPay(tx, {
      appointmentId: payment.appointment.id,
      now: new Date(),
    });
  }
  if (payment.refundOwedKey || payment.refunds.length > 0) return;
  if (mentorship?.status === "CANCELLED") {
    await stampTranchesOnCancel(tx, { paymentId, now: new Date() });
  }
  if (trial?.status === "CANCELLED") {
    await stampTrialEarningsOnCancel(tx, { paymentId, now: new Date() });
  }
}
