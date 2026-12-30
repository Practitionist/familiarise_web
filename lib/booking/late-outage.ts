/**
 * A session owed in full found on a mentorship plan that has already closed, lost to a platform problem or missed by
 * the expert: what it is still short of its full share. The learner's cancel stores the inputs of its quote, and the same quote asked again with that session known
 * says what the plan owed; a session the plan had held is owed its unit. Everything the payment already gave back
 * towards that comes off, whichever door sent it, so no session is paid twice.
 */

import type { Prisma } from "@prisma/client";

import {
  type MemberReturn,
  planPricing,
} from "@/lib/payments/billing/plan-payers-read";
import { payersShare } from "@/lib/payments/operations/plan-payers";
import type { Tx } from "@/lib/prisma";
import { isFreeCreditIntent } from "@/lib/payments/funding-rail";
import { creditStillUsedPaise } from "@/lib/payments/operations/credit-plan-return";
import {
  quoteBookingRefund,
  requoteWithLateOutages,
} from "@/lib/payments/operations/cancellation-policy";
import {
  REFUNDABLE_BALANCE_SELECT,
  owedBalancePaise,
} from "@/lib/payments/refundable-balance";
import { refundPaidForPaise } from "./class-series";
import { coverWithGoodwill } from "@/lib/payments/operations/goodwill-cost";
import { queuePartialCreditReturn } from "./plan-late-no-show-refund";
import {
  goodwillRoomPaise,
  PLAN_REFUND_SELECT,
  planAdvancesPaise,
} from "./plan-advances";
import {
  type PlanClose,
  pricedAs,
  RUINED_SELECT,
  type RuinedSession,
} from "./plan-cancel-quote";
import { refundNamesSession } from "./plan-no-show-rules";
import { PLAN_SESSION_SELECT, planSessionPaise } from "./plan-session-price";
import { takenOffByName } from "./plan-refund";

export type LateOutageShortfall =
  /** The close returned this session at its full share, or it was never part of the plan's price. */
  | { kind: "not-priced" }
  /** Nothing is left to pay the booking's own payer for this session; its member may still be owed a part. */
  | { kind: "whole" }
  | { kind: "owed"; paymentId: string; userId: string; amountPaise: number }
  /** Referral credit cannot be split: queued for an operator on this transaction. */
  | { kind: "credit" };

type PricedOutage =
  | { kind: "not-priced" | "whole" }
  | { kind: "credit"; paymentId: string }
  | {
      kind: "cash";
      paymentId: string;
      userId: string;
      /** What is still owed for the session. */
      duePaise: number;
      /** What of it the payment's balance can still send. */
      amountPaise: number;
      goodwillPaise: number;
      /** What goes back to the member's own card beside it. */
      member: MemberReturn[];
    };

const LATE_PAYMENT_SELECT = {
  id: true,
  userId: true,
  organizationId: true,
  amountPaise: true,
  paymentIntent: true,
  refundOwedKey: true,
  refundOwedPaise: true,
  goodwillCoveredPaise: true,
  refunds: { select: PLAN_REFUND_SELECT },
  disputes: REFUNDABLE_BALANCE_SELECT.disputes,
} satisfies Prisma.PaymentSelect;
type LatePayment = Prisma.Result<
  Tx["payment"],
  { select: typeof LATE_PAYMENT_SELECT },
  "findUniqueOrThrow"
>;

/** What the plan owed at its close, on top of what the close knew, for the sessions of `ruined`; before anything given back. */
function owedAtClose(
  ruined: readonly RuinedSession[],
  close: PlanClose,
  plan: {
    grossPaise: number;
    sessionsTotal: number;
    sessions: Parameters<typeof planSessionPaise>[0]["sessions"];
  },
): number {
  const { grossPaise } = plan;
  const as = (kind: ReturnType<typeof pricedAs>) =>
    ruined.filter((o) => pricedAs(o, close) === kind);
  const requoted = close.cancel
    ? requoteWithLateOutages(
        {
          ...close.cancel.quote,
          isFreeCreditFunded: false,
          grossPaise,
          refundablePaise: grossPaise,
          alreadyRefundedPaise: 0,
          payers: undefined,
        },
        as("void").length,
      ).refundPaise
    : 0;
  return as("held").reduce(
    (sum, { id: sessionId }) =>
      sum +
      planSessionPaise({
        amountPaise: grossPaise,
        sessionsTotal: plan.sessionsTotal,
        sessionId,
        sessions: plan.sessions,
        closedAt: close.at,
      }),
    requoted,
  );
}

/** What the payment already gave back, or still owes, for the ruled session, for the other late ones, and for the whole close. */
function givenBackTowards(
  payment: LatePayment,
  close: PlanClose,
  sessionId: string,
  otherIds: readonly string[],
): { forThis: number; forTheRest: number } {
  const live = payment.refunds.filter(
    (r) => r.status === "SUCCEEDED" || r.status === "PENDING",
  );
  const isThis = (key: string) => refundNamesSession(key, sessionId);
  const isOthers = (key: string) =>
    otherIds.some((id) => refundNamesSession(key, id));
  const paidFor = (names: (key: string) => boolean) =>
    live.reduce((sum, r) => sum + refundPaidForPaise(r, payment.id, names), 0);
  const marker = payment.refundOwedKey;
  const unsent =
    marker && isOthers(marker) && !live.some((r) => r.dedupeKey === marker)
      ? Number(payment.refundOwedPaise ?? 0)
      : 0;
  const byCancel = close.cancel
    ? quoteBookingRefund(close.cancel.quote).refundPaise +
      Number(payment.goodwillCoveredPaise)
    : 0;
  // The learner's cancel had netted every advance; its quote is asked again before them, so they all come off here.
  const advances = planAdvancesPaise(payment.refunds, payment.id, {
    after: close.cancel ? undefined : close.at,
    except: (key) => isThis(key) || isOthers(key),
  });
  return {
    forThis: paidFor(isThis),
    forTheRest: paidFor(isOthers) + unsent + byCancel + advances,
  };
}

/** {@link lateOutageShortfall}'s price, read only. */
async function priceLateOutage(
  tx: Tx,
  occ: RuinedSession & { appointmentId: string },
  close: PlanClose,
  plan: { paymentId: string; sessionsTotal: number },
): Promise<PricedOutage> {
  if (pricedAs(occ, close) === null) return { kind: "not-priced" };
  const payment = await tx.payment.findUnique({
    where: { id: plan.paymentId },
    select: LATE_PAYMENT_SELECT,
  });
  if (!payment) return { kind: "whole" };
  const marker = payment.refundOwedKey;
  if (marker && refundNamesSession(marker, occ.id)) return { kind: "whole" };

  const sessions = await tx.appointmentOccurrence.findMany({
    where: { appointmentId: occ.appointmentId },
    select: { ...PLAN_SESSION_SELECT, ...RUINED_SELECT },
  });
  const outages = sessions.filter(
    (o) =>
      o.id !== occ.id &&
      (o.outcome === "PLATFORM_OUTAGE" ||
        (o.outcome === "HOST_ABSENT" && o.outcomeConfirmedAt)),
  );
  const takenOff = await takenOffByName(tx, payment.id, [
    occ.id,
    ...outages.map((o) => o.id),
  ]);
  if (takenOff.has(occ.id)) return { kind: "whole" };
  const others = outages.filter(
    (o) => !takenOff.has(o.id) && pricedAs(o, close) !== null,
  );

  const credit =
    Number(payment.amountPaise) === 0 &&
    isFreeCreditIntent(payment.paymentIntent);
  // A cancel that priced the plan by its payment alone is topped up on the same price.
  const pricing = await planPricing(tx, {
    ...payment,
    organizationId:
      close.cancel && !close.cancel.quote.payers
        ? null
        : payment.organizationId,
  });
  // A credit plan has no cash price; a notional one says whether the session was left short.
  const grossPaise = credit ? plan.sessionsTotal * 10_000 : pricing.salePaise;
  /** What the payers get back with `ruined` owed in full, and the other late rulings read as the close had. */
  const payersWith = (ruined: readonly RuinedSession[]) =>
    pricing.atClose(
      new Map(
        [...others, occ].map((o) => [
          o.id,
          ruined.includes(o) ? "owed" : (pricedAs(o, close) ?? "owed"),
        ]),
      ),
    );
  const without = await payersWith(others);
  const withThis = await payersWith([...others, occ]);
  // What the close already counted: a cancel's own quote names it, and any other close had held every one of them.
  const countedPaise = close.cancel
    ? payersShare(close.cancel.quote.payers?.charges ?? [], []).settledPaise
    : (await payersWith([])).adjustPaise;
  const owing = (ruined: readonly RuinedSession[]) =>
    owedAtClose(ruined, close, {
      grossPaise,
      sessionsTotal: plan.sessionsTotal,
      sessions,
    });
  const owingAll =
    owing([...others, occ]) + withThis.adjustPaise - countedPaise;
  const adds = owingAll - owing(others) - without.adjustPaise + countedPaise;
  if (credit) {
    if (adds <= 0 || (await creditStillUsedPaise(tx, payment.id)) <= 0) {
      return { kind: "whole" };
    }
    return { kind: "credit", paymentId: payment.id };
  }
  const { forThis, forTheRest } = givenBackTowards(
    payment,
    close,
    occ.id,
    others.map((o) => o.id),
  );
  const balance = owedBalancePaise(Number(payment.amountPaise), payment);
  const duePaise = Math.min(adds, owingAll - forTheRest) - forThis;
  return {
    kind: "cash",
    paymentId: payment.id,
    userId: payment.userId,
    duePaise,
    amountPaise: Math.min(duePaise, balance),
    goodwillPaise: goodwillRoomPaise(payment),
    member: pricing.memberReturns(withThis.memberParts),
  };
}

/** What ruling `occ` owed in full would send of one payment now, and to its member beside it, writing nothing; 0 when a person returns it as credit. */
export async function lateOutageRefunds(
  ...args: Parameters<typeof priceLateOutage>
): Promise<{ paise: number; member: MemberReturn[] }> {
  const priced = await priceLateOutage(...args);
  return priced.kind === "cash"
    ? { paise: Math.max(0, priced.amountPaise), member: priced.member }
    : { paise: 0, member: [] };
}

/**
 * What `occ`, just found owed in full, is still owed by one payment of its closed plan: what the plan
 * owes for every such session, less all it gave back towards them, and never more than this session adds. The
 * caller holds the booking's lock and the plan's payments (`lockBookingPayments`).
 */
export async function lateOutageShortfall(
  tx: Tx,
  occ: RuinedSession & {
    appointmentId: string;
    /** The caller voids it as a platform problem later in this transaction. */
    lostToPlatformAt?: Date;
  },
  close: PlanClose,
  plan: { paymentId: string; sessionsTotal: number },
): Promise<LateOutageShortfall> {
  const priced = await priceLateOutage(tx, occ, close, plan);
  if (priced.kind === "credit") {
    await queuePartialCreditReturn(tx, {
      paymentId: priced.paymentId,
      appointmentId: occ.appointmentId,
      occurrenceId: occ.id,
      sessionsTotal: plan.sessionsTotal,
    });
    return { kind: "credit" };
  }
  if (priced.kind !== "cash") return { kind: priced.kind };
  const { paymentId, userId, duePaise, amountPaise, goodwillPaise } = priced;
  await coverWithGoodwill(tx, {
    paymentId,
    owedPaise: duePaise,
    sendsPaise: amountPaise,
    goodwillPaise,
    key: `outage:${occ.id}`,
    reason: "a session of a closed plan that is owed in full",
    lostToPlatformAt: occ.lostToPlatformAt,
  });
  return amountPaise > 0
    ? { kind: "owed", paymentId, userId, amountPaise }
    : { kind: "whole" };
}
