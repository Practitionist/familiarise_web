/**
 * Counted sessions a mentorship gives back: they leave its sponsor organisation's limit, and all that was charged for
 * the extra ones goes back to whoever was charged, the organisation or its member.
 */
import {
  reverseBookingUtilization,
  standingUses,
} from "@/lib/api/organizations/program-helpers";
import { LIVE_MENTORSHIP_STATUSES } from "@/lib/booking/transitions";
import {
  type RemovedPart,
  splitCharge,
} from "@/lib/payments/billing/charge-split";
import {
  givenBackAtClose,
  givenBackWhileRunning,
  readMeteredBooking,
} from "@/lib/payments/billing/kept-sessions";
import { returnMemberCharge } from "@/lib/payments/billing/member-charge-return";
import { settleInvoicesCreditedFor } from "@/lib/payments/billing/org-invoice-settlement";
import {
  orgChargesOf,
  warnChargesStillBilled,
} from "@/lib/payments/billing/overage-accrual-void";
import { WAIVED_AFTER_REFUND } from "@/lib/payments/billing/overage-transitions";
import {
  memberBaseReturnedKey,
  type PlanCharge,
  readPayers,
} from "@/lib/payments/billing/plan-payers-read";
import { outagesRefundedByName } from "@/lib/booking/plan-refund";
import { postLedgerTxn } from "@/lib/payments/ledger/post";
import { takeSharesOfClose } from "@/lib/payments/operations/goodwill-cost";
import { payersShare } from "@/lib/payments/operations/plan-payers";
import { takeOffOrgCharge } from "@/lib/payments/operations/refund";
import { prorate } from "@/lib/payments/utils/money";
import type { Tx } from "@/lib/prisma";

/**
 * Settles the sessions the mentorship has given back so far: a closed one every session it did not hold, but for the
 * part not refunded of one cancelled too late; a running one those a refund took off it for good. It compares with
 * what went back before, so running it again returns nothing. A session that waits for its verdict is settled by that
 * verdict's own refund.
 *
 * Runs before the booking's refund reverses the shares, which count what a member paid as well as the refund. Answers
 * whether a part a member paid left the price, for a close that owes no refund to take the shares back itself.
 */
export async function settleGivenBackSessions(
  tx: Tx,
  appointmentId: string,
): Promise<{ paymentId?: string; sharesOwed: boolean }> {
  const booking = await readMeteredBooking(tx, { appointmentId });
  const plan = booking?.payment.appointment?.mentorship;
  if (!booking || !plan || booking.payment.refundOwedKey) {
    return { sharesOwed: false };
  }
  const paymentId = booking.payment.id;
  const { returnedBps, kept } = LIVE_MENTORSHIP_STATUSES.includes(plan.status)
    ? givenBackWhileRunning(
        booking,
        0,
        undefined,
        await outagesRefundedByName(tx, paymentId, booking.appointmentIds),
      )
    : await givenBackAtClose(tx, booking);
  // A refund of the whole price has already given every session and charge back.
  if (returnedBps.length === 0 || (await standingUses(tx, paymentId)) === 0) {
    return { sharesOwed: false };
  }
  await lockMemberPayments(tx, paymentId);
  const payers = await readPayers(tx, booking);
  let sharesOwed = false;
  if (payers) {
    const { targets } = payersShare(
      payers.charges.map((c) => c.extra),
      returnedBps,
    );
    for (const [i, planCharge] of payers.charges.entries()) {
      const paise = targets[i] - planCharge.extra.returnedPaise;
      await countRefundedByHand(tx, planCharge, targets[i]);
      if (paise <= 0) continue;
      const left = await returnPart(tx, paymentId, planCharge, paise);
      sharesOwed ||= left;
    }
  }
  await reverseBookingUtilization(tx, {
    paymentId,
    reason: "Sessions never held, given back",
    uses: booking.appointmentIds.length,
    kept,
    orgChargesReturned: true,
  });
  return { paymentId, sharesOwed };
}

/** A capture locks the member's payment before their charge, so one that is under way is waited for, and read once it stands. */
const lockMemberPayments = (tx: Tx, bookingPaymentId: string) =>
  tx.$queryRaw`SELECT id FROM "Payment" WHERE "parentPaymentId" = ${bookingPaymentId}::uuid ORDER BY id FOR UPDATE`;

/** A charge its member got back by hand, or that refunds had used up when it was waived, has nothing left to return, but its session leaves the count of extra ones. */
async function countRefundedByHand(
  tx: Tx,
  { charge, extra }: PlanCharge,
  target: number,
): Promise<void> {
  if (
    charge.chargeStatus === "REVERSED" &&
    (charge.chargeFailureReason === null ||
      charge.chargeFailureReason === WAIVED_AFTER_REFUND) &&
    charge.overageBehavior === "CHARGE_MEMBER" &&
    target >= extra.returnedPaise
  ) {
    await splitCharge(tx, charge, null, true);
  }
}

/**
 * The same for a mentorship that closed owing its booking's payer no refund, whose cascade would do it. A ruling on
 * one session after the close names it (`ruledSessionId`), so pay already sent for it goes by who lost it.
 */
export async function settleCloseWithoutRefund(
  tx: Tx,
  appointmentId: string,
  ruledSessionId?: string,
): Promise<void> {
  const { paymentId, sharesOwed } = await settleGivenBackSessions(
    tx,
    appointmentId,
  );
  if (paymentId && sharesOwed) {
    await takeSharesOfClose(tx, paymentId, ruledSessionId);
  }
  if (paymentId) await settleInvoicesCreditedFor(tx, paymentId);
}

/** Returns `paise` of the price behind one charge, and records it on the charge. True when a member's part left the booking's price. */
async function returnPart(
  tx: Tx,
  bookingPaymentId: string,
  { charge, extra }: PlanCharge,
  paise: number,
): Promise<boolean> {
  const leftPaise =
    extra.slots.reduce((sum, slot) => sum + slot, 0) - extra.returnedPaise;
  const whole = paise >= leftPaise;
  const partOf = (amount: number) => prorate(amount, paise, leftPaise);
  const onBooking =
    charge.paymentId === null || charge.paymentId === bookingPaymentId;
  const isMembers = charge.overageBehavior === "CHARGE_MEMBER";
  const removed = await splitCharge(
    tx,
    charge,
    whole ? null : partOf,
    isMembers || onBooking,
  );
  if (!isMembers) {
    // On the booking itself, the booking's own refund carries it.
    if (!onBooking) await returnOwnLine(tx, bookingPaymentId, charge, removed);
    return false;
  }
  await returnMemberCharge(tx, bookingPaymentId, charge, removed, "NEVER_HELD");
  const basePaise = extra.offBooking.left.reduce((n, a) => n + partOf(a), 0);
  if (basePaise <= 0) return false;
  // The price no longer needs the discount that stood in for the member's part; the shares come back beside the refund.
  await postLedgerTxn(tx, {
    idempotencyKey: memberBaseReturnedKey(charge.id, removed.overageEventId),
    kind: "REFUND",
    paymentId: bookingPaymentId,
    description: "Extra session given back: its member's part of the price",
    postings: [
      {
        account: { kind: "PLATFORM_FEE" },
        direction: "DEBIT",
        amountPaise: basePaise,
      },
      {
        account: { kind: "DISCOUNT" },
        direction: "CREDIT",
        amountPaise: basePaise,
      },
    ],
  });
  return true;
}

/** Credits the organisation for a part of an extra charge it pays on an invoice line of its own. */
async function returnOwnLine(
  tx: Tx,
  bookingPaymentId: string,
  charge: PlanCharge["charge"],
  removed: RemovedPart,
): Promise<void> {
  const [owed] = await orgChargesOf(tx, bookingPaymentId, {
    paymentId: charge.paymentId,
  });
  if (!owed) return;
  // A refund that had already returned a share of the charge counts towards it.
  const returnedPaise = Math.max(0, charge.marginalPaise - owed.leftPaise);
  const paise = removed.whole
    ? owed.leftPaise
    : Math.min(owed.leftPaise, removed.marginalPaise - returnedPaise);
  if (paise <= 0) return;
  const { offPaise, covered } = await takeOffOrgCharge(
    tx,
    { ...owed, overageEventId: removed.overageEventId },
    paise,
    { reason: "Session past the limit, given back by its plan" },
  );
  if (owed.issuedInvoiceId && !covered && offPaise < paise) {
    await warnChargesStillBilled(tx, bookingPaymentId, [
      {
        paymentId: owed.paymentId,
        invoiceId: owed.issuedInvoiceId,
        paise: paise - offPaise,
      },
    ]);
  }
}
