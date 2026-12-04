/**
 * The terms a learner's own seat leave or class exit commits, sized by one
 * function for the preview and the locked commit, and the check that binds the
 * commit to the terms the dialog showed.
 */
import type { Tx } from "@/lib/prisma";
import { isFreeCreditIntent } from "@/lib/payments/funding-rail";
import { INCIDENT_REFUND_KEY_PREFIX } from "./incident-keys";
import { sizeReleasedSeatShareTx } from "@/lib/payments/operations/event-refunds";
import { owedBalancePaise } from "@/lib/payments/refundable-balance";
import type { SeatLeaveClick } from "@/schemas/seat-leave";
import { seatCarriesMoney } from "./pending-void-gate";
import type { SeatRefundPlan } from "./seat-leave";

/** The seat payment fields the sizing reads: `seatPayment`'s select. */
type SeatLeavePayment = Parameters<
  typeof sizeReleasedSeatShareTx
>[1]["payment"] &
  NonNullable<Parameters<typeof seatCarriesMoney>[0]> & {
    amount: number;
  };

export type SeatQuoteTerms = {
  refundPaise: number;
  refundPct: number;
  creditRestoresInFull: boolean;
  /** A payment carrying money or credit funds the seat. */
  paid: boolean;
  /** A refund on the payment does not record what it paid for: a person sizes this one. */
  supportDecides: boolean;
};

const NOTHING_PAID: SeatQuoteTerms = {
  refundPaise: 0,
  refundPct: 0,
  creditRestoresInFull: false,
  paid: false,
  supportDecides: false,
};

/**
 * What leaving pays back at `at`, and the plan the commit refunds. A full
 * leave refunds the balance, which already counts every earlier refund once.
 * A partial one (a class under way, the exit right) is sized by the
 * released-seat share: the leave's price of the sessions it gives up, less what
 * is owed or paid for them, capped at the balance, or left to a person when a
 * refund on the payment does not record what it paid for. With `write` the
 * share takes the payment row and records what a person must decide.
 */
export async function sizeSeatLeaveTx(
  tx: Tx,
  args: {
    appointmentId: string;
    userId: string;
    payment: SeatLeavePayment | null;
    plan: SeatRefundPlan;
    at: Date;
    cause: string;
    /** An organiser's removal from a class under way: every session not ended at `at`, in full, through the share. */
    undeliveredAtRelease?: boolean;
    write: boolean;
  },
): Promise<{ plan: SeatRefundPlan; terms: SeatQuoteTerms }> {
  const { payment, plan } = args;
  if (!payment || !seatCarriesMoney(payment)) {
    return { plan, terms: NOTHING_PAID };
  }
  const grossPaise = Number(payment.amount);
  if ("mode" in plan && !args.undeliveredAtRelease) {
    const refundPaise = owedBalancePaise(grossPaise, payment);
    const creditRestoresInFull = isFreeCreditIntent(payment.paymentIntent);
    return {
      plan,
      terms: {
        refundPaise,
        refundPct: refundPctOf(refundPaise, grossPaise, creditRestoresInFull),
        creditRestoresInFull,
        paid: true,
        supportDecides: false,
      },
    };
  }
  const share = await sizeReleasedSeatShareTx(tx, {
    appointmentId: args.appointmentId,
    userId: args.userId,
    payment,
    releasedAt: args.at,
    cause: args.cause,
    ...("amountPaise" in plan
      ? {
          undeliveredPaise: Math.max(
            0,
            plan.amountPaise - (await incidentRefundsPaise(tx, payment.id)),
          ),
        }
      : {}),
    write: args.write,
  });
  const sessions = plan.sessions;
  if (share.kind === "owed" && share.amountPaise === null) {
    return {
      plan: { mode: "full", sessions },
      terms: {
        refundPaise: 0,
        refundPct: 100,
        creditRestoresInFull: true,
        paid: true,
        supportDecides: false,
      },
    };
  }
  const refundPaise = share.kind === "owed" ? (share.amountPaise ?? 0) : 0;
  return {
    plan: { amountPaise: refundPaise, sessions },
    terms: {
      refundPaise,
      refundPct: refundPctOf(refundPaise, grossPaise, false),
      creditRestoresInFull: false,
      paid: true,
      supportDecides: share.kind === "person",
    },
  };
}

/**
 * What an incident already paid back on this payment. The leave prices a
 * voided session among the ones it gives up, so the incident's refund for it
 * comes off that price; the share leaves incident refunds alone.
 */
async function incidentRefundsPaise(
  tx: Pick<Tx, "refund">,
  paymentId: string,
): Promise<number> {
  const paid = await tx.refund.aggregate({
    where: {
      paymentId,
      status: { in: ["SUCCEEDED", "PENDING"] },
      dedupeKey: { startsWith: INCIDENT_REFUND_KEY_PREFIX },
    },
    _sum: { amountPaise: true },
  });
  return Number(paid._sum.amountPaise ?? 0);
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

  /** The 409 body, in the shape `readRefundQuoteChanged` reads, plus the seat's paid state and who sizes it. */
  toBody() {
    return {
      error: this.message,
      code: this.code,
      refundPaise: this.terms.refundPaise,
      refundPct: this.terms.refundPct,
      creditRestoresInFull: this.terms.creditRestoresInFull,
      paid: this.terms.paid,
      supportDecides: this.terms.supportDecides,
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
  const deciderChanged =
    (click.expectedSupportDecides ?? false) !== terms.supportDecides;
  if (
    click.expectedRefundPaise !== terms.refundPaise ||
    creditChanged ||
    paidChanged ||
    deciderChanged
  ) {
    throw new SeatRefundQuoteError("REFUND_QUOTE_CHANGED", terms);
  }
}
