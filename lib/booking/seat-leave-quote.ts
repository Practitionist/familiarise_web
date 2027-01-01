/**
 * The terms a learner's own seat leave or class exit commits, sized by one
 * function for the preview and the locked commit, and the check that binds the
 * commit to the terms the dialog showed.
 */
import type { Tx } from "@/lib/prisma";
import { isFreeCreditIntent } from "@/lib/payments/funding-rail";
import {
  creditSeatState,
  previewReleasedSeatShare,
  releasedSeatShareTx,
  type ReleasedSeatShare,
} from "@/lib/payments/operations/event-refunds";
import { recordPartialCreditTx } from "@/lib/payments/operations/partial-credit";
import { quoteMemberPart } from "@/lib/payments/billing/member-charge-return";
import { refundableBalancePaise } from "@/lib/payments/refundable-balance";
import { goodwillRoomPaise } from "./plan-advances";
import type { SeatLeaveClick, SeatSupportReason } from "@/schemas/seat-leave";
import { seatJoinedAt } from "@/lib/booking/seat-session";
import {
  type PaidByMember,
  shownRefundPaise,
} from "@/lib/payments/billing/paid-by-member";
import { seatLedger } from "./class-series";
import { seatCarriesMoney } from "./pending-void-gate";
import type { SeatRefundPlan } from "./seat-leave";

/** The seat payment fields the sizing reads: `seatPayment`'s select. */
type SeatLeavePayment = Parameters<typeof releasedSeatShareTx>[1]["payment"] &
  NonNullable<Parameters<typeof seatCarriesMoney>[0]> & {
    amountPaise: number;
    organizationId: string | null;
    paidByMember?: PaidByMember;
  } & Parameters<typeof goodwillRoomPaise>[0];

export type SeatQuoteTerms = {
  refundPaise: number;
  /** The learner pays the seat whole past their limit: all that goes back is theirs. */
  paidByMember?: true;
  /** What the learner paid themselves past their limit and gets back beside it, and what they no longer owe. */
  memberRefundPaise?: number;
  memberCancelledPaise?: number;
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
 * What leaving pays back at `at`, and the plan the commit refunds, sized by
 * the released-seat share for every paid seat: nothing delivered sends the
 * balance; otherwise the sessions not delivered (at the leave's own notice
 * price when the plan carries one, else each at its unit) less what is owed or
 * paid for them, capped at the balance, or left to a person when a refund on
 * the payment does not record what it paid for. The preview reads it; the
 * commit (`write`), which already holds the payment row, records what a
 * person must decide.
 */
export async function sizeSeatLeaveTx(
  tx: Tx,
  args: {
    appointmentId: string;
    userId: string;
    payment: SeatLeavePayment | null;
    plan: SeatRefundPlan;
    /** The seat's purchase facts, for which sessions it held. */
    seat: {
      createdAt: Date;
      holdStartedAt: Date | null;
      sessionsPurchased: number | null;
      sessionsSold: number[];
    };
    at: Date;
    cause: string;
    write: boolean;
  },
): Promise<SizedSeatLeave> {
  const { payment, plan } = args;
  if (!payment || !seatCarriesMoney(payment)) {
    return { plan, terms: NOTHING_PAID, supportReason: null, settled: null };
  }
  if (isFreeCreditIntent(payment.paymentIntent)) {
    const sized = await creditSeatSizing(tx, { ...args, payment });
    if (sized) return sized;
  }
  const seatArgs = {
    appointmentId: args.appointmentId,
    userId: args.userId,
    payment,
    releasedAt: args.at,
    cause: args.cause,
    ...("amountPaise" in plan ? { undeliveredPaise: plan.amountPaise } : {}),
    ...(plan.deliveredHeld === undefined
      ? {}
      : { deliveredHeld: plan.deliveredHeld }),
    ...(plan.sessionPrices ? { sessionPrices: plan.sessionPrices } : {}),
    ...(args.write ? { paymentLocked: true as const } : {}),
  };
  const share = args.write
    ? await releasedSeatShareTx(tx, seatArgs)
    : await previewReleasedSeatShare(tx, seatArgs);
  const grossPaise = Number(payment.amountPaise);
  const sessions = plan.sessions;
  if (share.kind === "owe" && share.amountPaise === null) {
    return {
      plan: { mode: "full", sessions },
      terms: {
        refundPaise: 0,
        refundPct: 100,
        creditRestoresInFull: true,
        paid: true,
        supportDecides: false,
      },
      supportReason: null,
      settled: null,
    };
  }
  const refundPaise = share.kind === "owe" ? (share.amountPaise ?? 0) : 0;
  const supportReason = supportReasonOf(share, payment.paymentIntent);
  const supportDecides = supportReason !== null;
  return {
    supportReason,
    settled: null,
    plan: { amountPaise: refundPaise, sessions },
    terms: {
      refundPaise: shownRefundPaise(payment, refundPaise),
      ...(payment.paidByMember && { paidByMember: true as const }),
      ...(await memberTerms(tx, payment, refundPaise)),
      refundPct: refundPctOf(refundPaise, grossPaise, false),
      creditRestoresInFull: false,
      paid: true,
      supportDecides,
    },
  };
}

/** Names nothing where the learner has no charge of their own that the refund lowers. */
async function memberTerms(
  tx: Tx,
  payment: SeatLeavePayment,
  refundPaise: number,
): Promise<Pick<SeatQuoteTerms, "memberRefundPaise" | "memberCancelledPaise">> {
  const member = await quoteMemberPart(
    tx,
    { mentorshipId: null, organizationId: payment.organizationId },
    {
      id: payment.id,
      refundablePaise: refundableBalancePaise(
        Number(payment.amountPaise),
        payment,
      ),
      goodwillPaise: goodwillRoomPaise(payment),
    },
    { refundPaise, member: { refundPaise: 0, cancelledPaise: 0 } },
  );
  return member.refundPaise + member.cancelledPaise > 0
    ? {
        memberRefundPaise: member.refundPaise,
        memberCancelledPaise: member.cancelledPaise,
      }
    : {};
}

/** A seat's sizing: the plan the commit refunds, the terms the click confirms, who decides, and why nothing is refunded when the refund door is not called. */
export type SizedSeatLeave = {
  plan: SeatRefundPlan;
  terms: SeatQuoteTerms;
  supportReason: SeatSupportReason | null;
  /** Nothing is owed and the refund door is not called: nothing was paid, or every held session was delivered. */
  settled: "NOTHING_PAID" | "DELIVERED" | null;
};

/**
 * The credits rail returns only referral credit the seat spent and has not had
 * back, for sessions it has not had. A `free_` seat that spent none (a 100 %
 * discount) was not paid for; one whose every held session was delivered owes
 * nothing; neither asks anyone. One already returned in part cannot be
 * restored whole again, so a person returns the rest and the commit writes
 * their item. Null leaves the seat to the released-seat share.
 */
async function creditSeatSizing(
  tx: Tx,
  args: {
    appointmentId: string;
    payment: SeatLeavePayment;
    plan: SeatRefundPlan;
    seat: {
      createdAt: Date;
      holdStartedAt: Date | null;
      sessionsPurchased: number | null;
      sessionsSold: number[];
    };
    at: Date;
    cause: string;
    write: boolean;
  },
): Promise<SizedSeatLeave | null> {
  const { payment, plan } = args;
  const zero: SeatRefundPlan = { amountPaise: 0, sessions: plan.sessions };
  const credit = await creditSeatState(tx, payment.id);
  if (credit.stillUsedPaise <= 0) {
    return {
      plan: zero,
      terms: NOTHING_PAID,
      supportReason: null,
      settled: "NOTHING_PAID",
    };
  }
  const ledger = await seatLedger(
    tx,
    {
      appointmentId: args.appointmentId,
      createdAt: seatJoinedAt(args.seat, payment),
      sessionsSold: args.seat.sessionsSold,
    },
    payment.amountPaise,
    args.at,
  );
  const delivered = plan.deliveredHeld ?? ledger.deliveredHeld;
  if (ledger.heldCount > 0 && delivered >= ledger.heldCount) {
    return {
      plan: zero,
      terms: { ...NOTHING_PAID, paid: true },
      supportReason: null,
      settled: "DELIVERED",
    };
  }
  if (!credit.claimed) return null;
  if (args.write) {
    await recordPartialCreditTx(tx, {
      paymentId: payment.id,
      appointmentId: args.appointmentId,
      delivered,
      cause: args.cause,
      partlyReturned: true,
    });
  }
  return {
    plan: zero,
    terms: { ...NOTHING_PAID, paid: true, supportDecides: true },
    supportReason: "PARTIAL_CREDIT",
    settled: null,
  };
}

/**
 * Why a person sizes this share: a refund on the payment records no purpose,
 * or a credit seat the share leaves unsent was delivered in part, which the
 * credits rail cannot split.
 */
function supportReasonOf(
  share: ReleasedSeatShare,
  paymentIntent: string,
): SeatSupportReason | null {
  if (share.kind === "parked") return "UNRECORDED_REFUND";
  if (share.kind === "none" && isFreeCreditIntent(paymentIntent)) {
    return "PARTIAL_CREDIT";
  }
  return null;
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
      memberRefundPaise: this.terms.memberRefundPaise,
      memberCancelledPaise: this.terms.memberCancelledPaise,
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
  const memberChanged =
    (click.expectedMemberRefundPaise ?? 0) !== (terms.memberRefundPaise ?? 0) ||
    (click.expectedMemberCancelledPaise ?? 0) !==
      (terms.memberCancelledPaise ?? 0);
  const creditChanged =
    click.expectedCreditRestoresInFull !== undefined &&
    click.expectedCreditRestoresInFull !== terms.creditRestoresInFull;
  const paidChanged =
    click.expectedPaid !== undefined && click.expectedPaid !== terms.paid;
  const deciderChanged =
    (click.expectedSupportDecides ?? false) !== terms.supportDecides;
  if (
    click.expectedRefundPaise !== terms.refundPaise ||
    memberChanged ||
    creditChanged ||
    paidChanged ||
    deciderChanged
  ) {
    throw new SeatRefundQuoteError("REFUND_QUOTE_CHANGED", terms);
  }
}
