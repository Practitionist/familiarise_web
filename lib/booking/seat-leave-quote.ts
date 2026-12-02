/**
 * The terms a learner's own seat leave or class exit commits, shared by the
 * preview and the locked commit, and the check that binds the commit to the
 * terms the dialog showed.
 */
import { isFreeCreditIntent } from "@/lib/payments/funding-rail";
import { refundableBalancePaise } from "@/lib/payments/refundable-balance";
import type { SeatLeaveClick } from "@/schemas/seat-leave";
import { seatCarriesMoney } from "./pending-void-gate";
import type { SeatRefundPlan } from "./seat-leave";

/** The seat payment fields the terms read: `seatPayment`'s select. */
type SeatMoney = NonNullable<Parameters<typeof seatCarriesMoney>[0]> &
  Parameters<typeof refundableBalancePaise>[1];

export type SeatQuoteTerms = {
  refundPaise: number;
  refundPct: number;
  creditRestoresInFull: boolean;
  /** A payment carrying money or credit funds the seat. */
  paid: boolean;
};

/** What leaving pays back under this plan: the balance on a full leave, else the class quote, never past the balance. */
export function seatQuoteTerms(
  payment: SeatMoney | null,
  plan: SeatRefundPlan,
): SeatQuoteTerms {
  if (!payment || !seatCarriesMoney(payment)) {
    return {
      refundPaise: 0,
      refundPct: 0,
      creditRestoresInFull: false,
      paid: false,
    };
  }
  const grossPaise = Number(payment.amount);
  const balance = refundableBalancePaise(grossPaise, payment);
  const refundPaise =
    "mode" in plan ? balance : Math.min(plan.amountPaise, balance);
  // The credits rail restores whole only on a full leave; a part needs a human.
  const creditRestoresInFull =
    isFreeCreditIntent(payment.paymentIntent) && "mode" in plan;
  return {
    refundPaise,
    refundPct: refundPctOf(refundPaise, grossPaise, creditRestoresInFull),
    creditRestoresInFull,
    paid: true,
  };
}

/** The share of the price returned; a ₹0 credit seat restored whole is 100 %. */
function refundPctOf(
  refundPaise: number,
  grossPaise: number,
  creditRestoresInFull: boolean,
): number {
  if (grossPaise > 0) {
    return Math.round((refundPaise * 10_000) / grossPaise) / 100;
  }
  return creditRestoresInFull ? 100 : 0;
}

/** The leave's terms differ from the ones it confirmed, or it confirmed none; nothing was committed. */
export class SeatRefundQuoteError extends Error {
  readonly httpStatus = 409 as const;
  constructor(
    readonly code: "REFUND_QUOTE_REQUIRED" | "REFUND_QUOTE_CHANGED",
    readonly terms: SeatQuoteTerms,
    paymentLanded = false,
  ) {
    super(seatQuoteMessage(code, paymentLanded));
    this.name = "SeatRefundQuoteError";
  }

  /** The 409 body, in the shape `readRefundQuoteChanged` reads, plus the seat's paid state. */
  toBody() {
    return {
      error: this.message,
      code: this.code,
      refundPaise: this.terms.refundPaise,
      refundPct: this.terms.refundPct,
      creditRestoresInFull: this.terms.creditRestoresInFull,
      paid: this.terms.paid,
    };
  }
}

function seatQuoteMessage(
  code: SeatRefundQuoteError["code"],
  paymentLanded: boolean,
): string {
  if (code === "REFUND_QUOTE_REQUIRED") {
    return "Check the refund for leaving this seat, then confirm again.";
  }
  if (paymentLanded) {
    return "Your payment just went through. Review the refund before you leave.";
  }
  return "The refund for leaving this seat has changed since you saw it. Check the new amount and confirm again.";
}

/**
 * Throws unless the click confirmed these terms. A paid seat needs a confirmed
 * amount; a free or unpaid one needs none, but a click that saw it unpaid never
 * leaves it paid.
 */
export function assertSeatQuoteConfirmed(
  terms: SeatQuoteTerms,
  click: SeatLeaveClick | undefined,
): void {
  if (terms.paid && click?.expectedPaid === false) {
    throw new SeatRefundQuoteError("REFUND_QUOTE_CHANGED", terms, true);
  }
  if (click?.expectedRefundPaise === undefined) {
    if (!terms.paid) return;
    throw new SeatRefundQuoteError("REFUND_QUOTE_REQUIRED", terms);
  }
  const creditChanged =
    click.expectedCreditRestoresInFull !== undefined &&
    click.expectedCreditRestoresInFull !== terms.creditRestoresInFull;
  const paidChanged =
    click.expectedPaid !== undefined && click.expectedPaid !== terms.paid;
  if (
    click.expectedRefundPaise !== terms.refundPaise ||
    creditChanged ||
    paidChanged
  ) {
    throw new SeatRefundQuoteError("REFUND_QUOTE_CHANGED", terms);
  }
}
