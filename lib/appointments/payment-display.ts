/**
 * How one Payment row reads on the attendee's booking page: who funded it,
 * which rail it rode, and where its receipt is. Pure, so the detail client
 * can import it (prisma → pg → fs breaks the build) and a test can pin it.
 *
 * The funding legs are the truth for sponsorship and for the rail's wording;
 * `paymentMethod` is the instrument, read only for a row with no legs. `Appointment.organizationId`
 * is NOT a sponsorship signal — checkout stamps it on a PERSONAL-funded booking
 * too, where the member paid their own card and must see the amount.
 */

import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";
import { formatCurrencyAmount } from "@/utils/formatting";

export type PaymentFunding = "ORG" | "SELF" | "CREDITS";

export type PaymentDisplayLike = {
  id: string;
  paymentStatus: string;
  paymentMethod: string;
  paymentGateway: string;
  receiptUrl: string | null;
  consumerInvoice: { id: string } | null;
  /** Required: an org-funded row is told apart only by its legs. */
  legs: ReadonlyArray<{ source: string; amountPaise?: PaiseLike }>;
  refunds?: ReadonlyArray<{ amountPaise: PaiseLike }>;
};

type PaiseLike = bigint | number | string;

/** The funding leg sources in display order; `*_REVERSAL` legs are refunds, not funding. */
const FUNDING_LEG_ORDER = [
  "CARD",
  "REFERRAL_CREDIT",
  "WALLET",
  "INVOICE_ACCRUAL",
  "OVERAGE_INVOICE_ACCRUAL",
  "LICENSE",
] as const;

export type FundingLegSource = (typeof FUNDING_LEG_ORDER)[number];

/** Each funding leg's rail in the payer's words. */
const LEG_RAIL_LABEL: Record<FundingLegSource, string> = {
  CARD: "card / UPI",
  REFERRAL_CREDIT: "referral credit",
  WALLET: "organisation wallet",
  INVOICE_ACCRUAL: "invoiced to the organisation",
  OVERAGE_INVOICE_ACCRUAL: "invoiced to the organisation",
  LICENSE: "organisation licence",
};

const ORG_LEG_SOURCES = new Set<string>([
  "WALLET",
  "LICENSE",
  "INVOICE_ACCRUAL",
  "OVERAGE_INVOICE_ACCRUAL",
]);

/** The two fields the funding rule reads; an earner-side row need carry no more. */
export type PaymentFundingLike = Pick<
  PaymentDisplayLike,
  "legs" | "paymentMethod"
>;

/** A row with no legs is a free booking (no instrument) or a gateway row before its card leg. */
export function paymentFunding(p: PaymentFundingLike): PaymentFunding {
  const { legs } = p;
  if (legs.length > 0) {
    if (legs.some((l) => ORG_LEG_SOURCES.has(l.source))) return "ORG";
    if (legs.some((l) => l.source === "CARD")) return "SELF";
    return "CREDITS";
  }
  return p.paymentMethod === "NONE" ? "CREDITS" : "SELF";
}

export const isSponsoredPayment = (p: PaymentFundingLike): boolean =>
  paymentFunding(p) === "ORG";

/**
 * What a door recorded as owed to the payer and has not settled yet; nothing on an
 * organisation's payment. `returnedPaise` is what already went back.
 */
export function refundStillOwedPaise(
  p: PaymentFundingLike & {
    amountPaise: PaiseLike;
    refundOwedPaise?: PaiseLike | null;
  },
  returnedPaise: number,
): number {
  if (isSponsoredPayment(p)) return 0;
  return Math.min(
    Number(p.refundOwedPaise ?? 0),
    Number(p.amountPaise) - returnedPaise,
  );
}

/** The money states in which the viewer's money was actually taken. */
const MONEY_TAKEN_STATES: ReadonlySet<string> = new Set([
  "PAID",
  "PARTIALLY_REFUNDED",
  "REFUND_PENDING",
  "REFUNDED",
  "DISPUTED",
]);

/**
 * Whether the viewer was charged: money was taken on a charge the
 * organisation did not fund, or the viewer paid a co-pay of their own (an
 * organisation-paid overage child is not theirs).
 */
export function viewerWasCharged(
  moneyState: string,
  payments: readonly (PaymentFundingLike & {
    paymentStatus: string;
    childPayments: readonly (PaymentFundingLike & {
      userId: string | null;
      paymentStatus: string;
      amountPaise: number | string;
    })[];
  })[],
  viewerId: string | null | undefined,
): boolean {
  if (
    MONEY_TAKEN_STATES.has(moneyState) &&
    payments.some(
      (p) => p.paymentStatus === "SUCCEEDED" && !isSponsoredPayment(p),
    )
  ) {
    return true;
  }
  return payments.some((p) =>
    p.childPayments.some(
      (c) =>
        c.userId === viewerId &&
        c.paymentStatus === "SUCCEEDED" &&
        Number(c.amountPaise) > 0 &&
        !isSponsoredPayment(c),
    ),
  );
}

/** Who paid, in plain words: the sponsoring organisation, or the attendee. */
export function payerSentence(
  funding: PaymentFunding,
  organizationName: string | null,
): string {
  if (funding !== "ORG") return "Paid by you";
  return organizationName
    ? `Paid by ${organizationName}`
    : "Paid by your organisation";
}

const GATEWAY_NAME: Record<string, string> = {
  RAZORPAY: "Razorpay",
  STRIPE: "Stripe",
};

/**
 * "via …" on the money line. A self-paid row names the gateway, since CARD is
 * recorded for every gateway charge; an org or credit row names its lead leg.
 */
export function paymentRailLabel(p: PaymentDisplayLike): string | null {
  const funding = paymentFunding(p);
  if (funding === "SELF") return GATEWAY_NAME[p.paymentGateway] ?? null;
  const sources = new Set(p.legs.map((l) => l.source));
  const lead = FUNDING_LEG_ORDER.find(
    (s) => sources.has(s) && (funding === "CREDITS" || ORG_LEG_SOURCES.has(s)),
  );
  return lead ? LEG_RAIL_LABEL[lead] : "credits";
}

export interface FundingBreakdownEntry {
  source: FundingLegSource;
  label: string;
  amountPaise: number;
}

/**
 * What each rail carried, merged by wording and in a fixed order. Reversal
 * legs are left to the refund lines. Every entry but REFERRAL_CREDIT and a
 * 0-value LICENSE sums to `Payment.amountPaise` (the payment_legs_sum_to_amount trigger).
 */
export function paymentFundingBreakdown(
  legs: ReadonlyArray<{ source: string; amountPaise: PaiseLike }>,
): FundingBreakdownEntry[] {
  const byLabel = new Map<string, FundingBreakdownEntry>();
  for (const source of FUNDING_LEG_ORDER) {
    const label = LEG_RAIL_LABEL[source];
    for (const leg of legs.filter((l) => l.source === source)) {
      const entry = byLabel.get(label) ?? { source, label, amountPaise: 0 };
      entry.amountPaise += Number(leg.amountPaise);
      byLabel.set(label, entry);
    }
  }
  const entries = [...byLabel.values()];
  const funded = entries.filter((e) => e.amountPaise !== 0);
  return funded.length > 0 ? funded : entries;
}

export interface PaymentDiscountBreakdown {
  /** Paise a discount code took off the list price; 0 when no code was used. */
  codeDiscountPaise: number;
  /** Paise the referral welcome discount took off the list price. */
  welcomeDiscountPaise: number;
}

/**
 * The pre-tax discounts on one Payment, from the stored fields alone.
 * `amount` = `originalAmountPaise` - discounts + `taxAmountPaise` - referral credit, so
 * the code's share is what remains once the welcome discount and the credit
 * legs are accounted for. A row with no code never reports a code discount.
 */
export function paymentDiscountBreakdown(p: {
  originalAmountPaise: PaiseLike;
  taxAmountPaise: PaiseLike;
  amountPaise: PaiseLike;
  welcomeDiscountPaise?: PaiseLike | null;
  hasDiscountCode: boolean;
  legs?: ReadonlyArray<{ source: string; amountPaise: PaiseLike }>;
}): PaymentDiscountBreakdown {
  const welcome = Math.max(0, Number(p.welcomeDiscountPaise ?? 0));
  if (!p.hasDiscountCode) {
    return { codeDiscountPaise: 0, welcomeDiscountPaise: welcome };
  }
  const credits = (p.legs ?? [])
    .filter((l) => l.source === "REFERRAL_CREDIT")
    .reduce((sum, l) => sum + Number(l.amountPaise), 0);
  const totalDiscount =
    Number(p.originalAmountPaise) +
    Number(p.taxAmountPaise) -
    credits -
    Number(p.amountPaise);
  return {
    codeDiscountPaise: Math.max(0, totalDiscount - welcome),
    welcomeDiscountPaise: welcome,
  };
}

/** "₹800 card / UPI + ₹200 referral credit". */
export function formatFundingBreakdown(
  entries: ReadonlyArray<FundingBreakdownEntry>,
  currency: string,
): string {
  return entries
    .map((e) => `${formatCurrencyAmount(e.amountPaise, currency)} ${e.label}`)
    .join(" + ");
}

/**
 * The buyer's receipt: the statutory tax invoice when one was issued (#1365),
 * else the gateway receipt the row carries (#1527 CE-32: fetched, never
 * rendered). Only a captured payment has one to show — a refund does not
 * unissue the invoice, it adds a credit note beside it.
 */
export function receiptHref(p: PaymentDisplayLike): string | null {
  if (p.paymentStatus !== "SUCCEEDED") return null;
  if (p.consumerInvoice) return `/api/payments/${p.id}/invoice/pdf`;
  if (p.receiptUrl && /^https?:\/\//.test(p.receiptUrl)) return p.receiptUrl;
  return null;
}

export type RefundRail = "GATEWAY" | "INTERNAL" | "CREDITS" | null;

export interface RefundRailAmounts {
  estimatedRefundPaise: number;
  currency: string;
  refundPct: number;
  prorated: boolean;
  /** Earlier refunds or disputes on the payment lowered the estimate, so no percentage of the price describes it. */
  lessEarlierRefunds?: boolean;
  /** Nothing was paid, in money or in referral credit: a free booking. */
  freeBooking?: boolean;
  /** Plan sessions a platform problem took, returned in full, and their part of the estimate. */
  outageSessions?: number;
  outageRefundPaise?: number;
  /** Beside the estimate: a member's own extra charge, back to their card, or no longer asked. */
  memberRefundPaise?: number;
  memberCancelledPaise?: number;
  /** The booking's organisation paid nothing for it: all that goes back is the member's. */
  paidByMember?: boolean;
}

/** What a refund line names: the booking's own refund, or what the member who paid for all of it gets back. */
export const goesBackPaise = (
  quote: Pick<
    RefundRailAmounts,
    "estimatedRefundPaise" | "memberRefundPaise" | "paidByMember"
  >,
): number =>
  quote.paidByMember
    ? (quote.memberRefundPaise ?? 0)
    : quote.estimatedRefundPaise;

/** A member's charge for a booking they had not paid yet, once the booking is refunded. */
export interface UnpaidCharge {
  cancelledPaise: number;
  leftToPayPaise: number;
}

/** What becomes of it, said to the member or of them: nothing is left to pay, or how much less; empty when nothing changed. */
export function unpaidChargeLine(
  { cancelledPaise, leftToPayPaise }: UnpaidCharge,
  payerIs: "you" | "learner" = "you",
): string {
  if (cancelledPaise <= 0) return "";
  const [subject, whose] =
    payerIs === "you" ? ["You", "your"] : ["They", "their"];
  const cancelled = formatCurrencyAmount(cancelledPaise, SETTLEMENT_CURRENCY);
  return leftToPayPaise > 0
    ? `${cancelled} of ${whose} extra charge is cancelled, and ${formatCurrencyAmount(leftToPayPaise, SETTLEMENT_CURRENCY)} is left to pay.`
    : `${subject} no longer need to pay ${whose} extra charge of ${cancelled}.`;
}

const MEMBER_WORDS = {
  you: {
    paid: "you paid",
    card: "your card",
    owes: "You no longer have",
    forSession: "for a session past your programme's limit",
  },
  learner: {
    paid: "the learner paid",
    card: "their card",
    owes: "The learner no longer has",
    forSession: "for a session past their programme's limit",
  },
  learners: {
    paid: "learners paid",
    card: "their cards",
    owes: "Learners no longer have",
    forSession: "for sessions past their programme's limit",
  },
};

/** What a quoted refund says beside its amount: the part for sessions a platform problem took, and what a member's own charge gives back. */
export function refundDetailLines(
  quote: Pick<
    RefundRailAmounts,
    | "outageSessions"
    | "outageRefundPaise"
    | "memberRefundPaise"
    | "memberCancelledPaise"
    | "currency"
  >,
  /** Who it goes back to: the reader, one learner, or some of an event's. */
  payerIs: keyof typeof MEMBER_WORDS = "learner",
): string {
  const payer = MEMBER_WORDS[payerIs];
  const { forSession } = payer;
  const { memberRefundPaise = 0, memberCancelledPaise = 0, currency } = quote;
  const paidBack =
    memberRefundPaise > 0
      ? ` ${formatCurrencyAmount(memberRefundPaise, currency)} ${payer.paid} ${forSession} goes back to ${payer.card}.`
      : "";
  const cancelled =
    memberCancelledPaise > 0
      ? ` ${payer.owes} to pay ${formatCurrencyAmount(memberCancelledPaise, currency)} ${forSession}.`
      : "";
  return `${outageRefundLine(quote)}${paidBack}${cancelled}`;
}

function outageRefundLine(
  quote: Pick<
    RefundRailAmounts,
    "outageSessions" | "outageRefundPaise" | "currency"
  >,
): string {
  const sessions = quote.outageSessions ?? 0;
  if (sessions <= 0) return "";
  const amount = formatCurrencyAmount(
    quote.outageRefundPaise ?? 0,
    quote.currency,
  );
  return ` ${amount} of it is for ${sessions} session${sessions === 1 ? "" : "s"} lost to a problem on our side, returned in full.`;
}

/** The plan sessions a cancel leaves for their result, said to whoever cancels; empty when there are none. */
export function awaitingResultLine(quote: {
  sessionsAwaitingResult?: number;
  fundingRail?: string | null;
}): string {
  const sessions = quote.sessionsAwaitingResult;
  if (!sessions) return "";
  // A person sizes what comes back of referral credit, so no refund is promised.
  if (quote.fundingRail === "CREDITS") {
    return sessions === 1
      ? "1 session has ended and waits for its result, so it isn't in this refund. If it turns out it wasn't held, our team reviews the credit return for it."
      : `${sessions} sessions have ended and wait for their results, so they aren't in this refund. Our team reviews the credit return for any that turns out not to have been held.`;
  }
  return sessions === 1
    ? "1 session has ended and waits for its result, so it isn't in this refund. If it turns out it wasn't held, it is refunded then."
    : `${sessions} sessions have ended and wait for their results, so they aren't in this refund. Any that turns out not to have been held is refunded then.`;
}

/** Not "returned": an earlier refund may still be on its way, and a dispute only holds the money. */
const LESS_EARLIER_REFUNDS =
  "after taking off earlier refunds and disputes on this payment";

/** A quote's terms for whoever sends the refund: its percentage, or that earlier refunds are off it. */
export function refundTermsNote(
  quote: Pick<
    RefundRailAmounts,
    "refundPct" | "lessEarlierRefunds" | "paidByMember"
  >,
): string {
  if (quote.paidByMember) return ".";
  return quote.lessEarlierRefunds
    ? `, ${LESS_EARLIER_REFUNDS}.`
    : ` (${quote.refundPct}%).`;
}

/** The sentence for a booking that cost nothing; shared by the dialog, the toast and the preview. */
export const FREE_BOOKING_REFUND_LINE =
  "Nothing was paid for this, so there is nothing to refund.";

/**
 * A SUCCEEDED payment worth nothing: no gateway amount and no referral credit
 * leg. A credit-funded booking also has amount 0 but carries a credit leg.
 */
export function isFreePayment(p: {
  amountPaise: PaiseLike;
  legs?: PaymentDisplayLike["legs"];
}): boolean {
  if (Number(p.amountPaise) !== 0 || !p.legs) return false;
  return !p.legs.some(
    (l) =>
      ORG_LEG_SOURCES.has(l.source) ||
      (l.source === "REFERRAL_CREDIT" && Number(l.amountPaise ?? 0) > 0),
  );
}

/**
 * The refund sentence for one seat, by the rail the money comes back on.
 * Credits are all-or-nothing (#1161): only a full-refund window restores them
 * automatically. On the INTERNAL rail the learner never paid — the wallet,
 * invoice accrual or licence did — so the sentence never names their card.
 */
export function refundRailLine(
  fundingRail: RefundRail,
  amounts: RefundRailAmounts,
): string {
  if (amounts.freeBooking) return FREE_BOOKING_REFUND_LINE;
  if (fundingRail === "CREDITS") {
    return amounts.refundPct === 100
      ? "You paid with referral credits — they'll be restored to your balance."
      : "You paid with referral credits, and this cancellation falls in a partial-refund window — restoration is reviewed manually rather than returned automatically.";
  }
  const details = refundDetailLines(amounts, "you");
  if (amounts.estimatedRefundPaise <= 0) return noRefundLine(amounts, details);
  const amount = `~${formatCurrencyAmount(amounts.estimatedRefundPaise, amounts.currency)}`;
  const base = amounts.prorated
    ? " of the price of the sessions not held yet"
    : "";
  const terms = amounts.lessEarlierRefunds
    ? LESS_EARLIER_REFUNDS
    : `(${amounts.refundPct}%${base})`;
  if (fundingRail !== "INTERNAL") {
    return `You'll be refunded ${amount} ${terms}. Refunds reach your original payment method in 5–7 working days.${details}`;
  }
  const charged = amounts.memberRefundPaise
    ? ""
    : "; nothing was charged to you";
  return `Your organisation is credited ${amount} ${terms}. Your organisation's balance is restored${charged}.${details}`;
}

const TAKEN_UP =
  "earlier refunds and disputes on this payment take up all that this cancellation would return.";

/** Nothing goes back to the booking's payer, though a member's own extra charge still may (`details`). */
function noRefundLine(
  {
    lessEarlierRefunds,
    paidByMember,
  }: Pick<RefundRailAmounts, "lessEarlierRefunds" | "paidByMember">,
  details: string,
): string {
  if (details && paidByMember) {
    return `Your organisation paid nothing for this, so nothing goes back to it.${details}`;
  }
  if (details) {
    const sponsor = lessEarlierRefunds
      ? `Nothing more goes back to your organisation: ${TAKEN_UP}`
      : "Nothing goes back to your organisation at this notice.";
    return `${sponsor}${details}`;
  }
  return lessEarlierRefunds
    ? `Nothing more can be refunded: ${TAKEN_UP}`
    : "No refund at this notice — cancelling now returns nothing under the booking's cancellation policy.";
}

/**
 * A whole-event cancel's line for the paid seats support decides, because an
 * earlier refund on their payment does not say what it was for; "more" only
 * when other attendees are refunded. Empty when there are none.
 */
export function supportDecidedSeatsLine(
  supportSeats: number,
  refundedAttendees: number,
): string {
  if (supportSeats <= 0) return "";
  const more = refundedAttendees > 0 ? " more" : "";
  const who = supportSeats === 1 ? "attendee" : "attendees";
  return `Our support team decides the refund for ${supportSeats}${more} ${who}, because an earlier refund on their payment does not say what it was for.`;
}
