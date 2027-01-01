/**
 * A lost dispute on a member's own payment beside a booking: that payment carries no earnings, so the pay it stood
 * behind comes back from the booking's, in the part of the sale the bank took, as a booking's own lost dispute takes it.
 */
import {
  memberLossOf,
  type MemberLoss,
} from "@/lib/payments/billing/member-loss";
import { CREDIT_BACK_PREFIX } from "@/lib/payments/billing/member-paid-record";
import { hasBookingJournal } from "@/lib/payments/billing/overage-base-carve";
import { readPaidByMember } from "@/lib/payments/billing/paid-by-member";
import { saleByValue } from "@/lib/payments/billing/plan-payers-read";
import {
  type InvoicedSale,
  isPastConsumerGstCutoff,
} from "@/lib/payments/billing/supply-date";
import { postLedgerTxn, type Posting } from "@/lib/payments/ledger/post";
import { refundReversalBasis } from "@/lib/payments/ledger/refund-reversal-basis";
import { stopPayoutsForRefundTx } from "@/lib/payments/payouts/payment-hold";
import { prorate } from "@/lib/payments/utils/money";
import type { Tx } from "@/lib/prisma";
import {
  COVER_INCLUDE,
  reversedOnSharesPaise,
  shareDebits,
  wholePriceOf,
} from "./goodwill-cost";
import { expertClawbackKey } from "./reversal-engine";
import { netOwedOfDisputeReturn } from "./refund-owed";
import { reverseShares } from "./share-reversal";

/** Pay already sent to the bank that the loss turned into debts, for the operators' page. */
export interface PaidShareDebt {
  paymentId: string;
  /** Net of the tax withheld: what can be collected. */
  amountPaise: number;
  grossReversedPaise: number;
  earnings: number;
  clawbackKeys: string[];
}

/** Null when the disputed payment is not a member's beside a booking, or none of its pay had left. Run after the figure is recorded. */
export async function takePayOfMemberLoss(
  tx: Tx,
  dispute: {
    id: string;
    disputeId: string;
    paymentId: string;
    /** What the bank took. */
    lostPaise: number;
    /** The booking the disputed payment is beside. */
    bookingPaymentId: string | null;
  },
): Promise<PaidShareDebt | null> {
  const { bookingPaymentId } = dispute;
  if (!bookingPaymentId) return null;
  await stopPayoutsForRefundTx(tx, bookingPaymentId);
  const booking = await tx.payment.findUniqueOrThrow({
    relationLoadStrategy: "join",
    where: { id: bookingPaymentId },
    include: COVER_INCLUDE,
  });
  const by = (await readPaidByMember(tx, [booking])).get(booking.id);
  const byValue = by
    ? wholePriceOf(by.pricePaise)
    : await saleByValue(tx, booking);
  const reversedPaise = by ? by.returnedPaise : reversedOnSharesPaise(booking);
  const sale = byValue && {
    salePaise: byValue.salePaise,
    taxPaise: byValue.taxBesideMembers(booking.taxAmountPaise ?? 0),
  };
  const before = await memberLossOf(tx, booking, sale, dispute.id);
  // What a seat they paid whole still owes them comes off by the bank's return, as on a seat its learner bought.
  if (by && (booking.appointment?.classId || booking.appointment?.webinarId)) {
    await netShareOwedBack(tx, dispute);
  }
  const after = await memberLossOf(tx, booking, sale);
  if (!after) return null;
  const key = `dispute:${dispute.id}`;
  const taken = await reverseShares(tx, booking, reversedPaise, {
    source: { cause: "CHARGEBACK", disputeId: dispute.id },
    key,
    amountPaise: after.basePaise - (before?.basePaise ?? 0),
    reason: `chargeback lost (dispute ${dispute.disputeId})`,
    byValue,
  });
  await journalLoss(tx, booking, taken, {
    idempotencyKey: `chargeback:${dispute.disputeId}:booking`,
    lostPaise: after.basePaise - (before?.basePaise ?? 0),
    wholePrice: by && { pricePaise: by.pricePaise, reversedPaise, after },
  });
  return paidShareDebt(booking, taken, key);
}

/** Goodwill still owed on their payment is on top of the sale, so the bank's return takes nothing off it. */
async function netShareOwedBack(
  tx: Tx,
  { paymentId, lostPaise }: { paymentId: string; lostPaise: number },
): Promise<void> {
  const { refundOwedKey } = await tx.payment.findUniqueOrThrow({
    where: { id: paymentId },
    select: { refundOwedKey: true },
  });
  if (refundOwedKey?.startsWith(CREDIT_BACK_PREFIX)) {
    await netOwedOfDisputeReturn(tx, paymentId, lostPaise);
  }
}

type Booking = Parameters<typeof shareDebits>[0] &
  InvoicedSale & { id: string; taxAmountPaise: number | null };
type Taken = Awaited<ReturnType<typeof reverseShares>>;

/** The shares, our fee and the GST in the price go back against the discount that stood in for the member's money. */
async function journalLoss(
  tx: Tx,
  booking: Booking,
  { appliedByEarning, appliedByOrgEarning }: Taken,
  by: {
    idempotencyKey: string;
    lostPaise: number;
    /** Set where the member paid the price with its GST; any other GST was billed to the organisation and stays. */
    wholePrice?: {
      pricePaise: number;
      reversedPaise: number;
      after: MemberLoss;
    };
  },
): Promise<void> {
  const shares = shareDebits(booking, appliedByEarning, appliedByOrgEarning);
  if (!(await hasBookingJournal(tx, booking.id))) return;
  let gst = 0;
  if (by.wholePrice && !(await isPastConsumerGstCutoff(tx, booking))) {
    const { pricePaise, reversedPaise, after } = by.wholePrice;
    const { gstReversedPaise } = await refundReversalBasis(
      tx,
      booking.id,
      (paise) => paise,
      false,
    );
    const back = Math.min(pricePaise, reversedPaise + after.basePaise);
    gst = Math.max(
      0,
      prorate(booking.taxAmountPaise ?? 0, back, pricePaise) - gstReversedPaise,
    );
  }
  const fee =
    by.lostPaise - gst - shares.reduce((sum, p) => sum + p.amountPaise, 0);
  const postings: Posting[] = [
    ...shares,
    { account: { kind: "GST_PAYABLE" }, direction: "DEBIT", amountPaise: gst },
    {
      account: { kind: "PLATFORM_FEE" },
      direction: fee > 0 ? "DEBIT" : "CREDIT",
      amountPaise: Math.abs(fee),
    },
    {
      account: { kind: "DISCOUNT" },
      direction: "CREDIT",
      amountPaise: by.lostPaise,
    },
  ];
  const moved = postings.filter((p) => p.amountPaise > 0);
  if (moved.length === 0) return;
  await postLedgerTxn(tx, {
    idempotencyKey: by.idempotencyKey,
    kind: "REFUND",
    paymentId: booking.id,
    postings: moved,
  });
}

function paidShareDebt(
  booking: {
    id: string;
    earnings: readonly {
      id: string;
      status: string;
      payoutId: string | null;
      payout: { status: string } | null;
    }[];
  },
  { appliedByEarning, taxBack }: Taken,
  key: string,
): PaidShareDebt | null {
  const paid = booking.earnings.filter(
    (e) => e.status === "PAID" && (appliedByEarning.get(e.id) ?? 0) > 0,
  );
  if (paid.length === 0) return null;
  const grossReversedPaise = paid.reduce(
    (sum, e) => sum + (appliedByEarning.get(e.id) ?? 0),
    0,
  );
  return {
    paymentId: booking.id,
    amountPaise:
      grossReversedPaise -
      paid.reduce((sum, e) => sum + (taxBack.get(e.id) ?? 0), 0),
    grossReversedPaise,
    earnings: paid.length,
    clawbackKeys: [
      ...new Set(
        paid.flatMap((e) =>
          e.payoutId && e.payout?.status === "COMPLETED"
            ? [expertClawbackKey(key, e.payoutId)]
            : [],
        ),
      ),
    ],
  };
}
