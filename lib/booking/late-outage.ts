/**
 * A session owed in full found on a mentorship plan that has already closed, lost to a platform problem or missed by
 * the expert: what it is still short of its full share. The learner's cancel stores the inputs of its quote, and the same quote asked again with that session known
 * says what the plan owed; a session the plan had held is owed its unit. Everything the payment already gave back
 * towards that comes off, whichever door sent it, so no session is paid twice.
 */
import type { AppointmentStatus, Prisma } from "@prisma/client";
import { z } from "zod";

import type { SessionReading } from "@/lib/payments/billing/kept-sessions";
import {
  type MemberReturn,
  planPricing,
} from "@/lib/payments/billing/plan-payers-read";
import {
  payersShare,
  planPayersSchema,
} from "@/lib/payments/operations/plan-payers";
import type { Tx } from "@/lib/prisma";
import { recordSystemEvent } from "@/lib/enterprise/system-events";
import { isFreeCreditIntent } from "@/lib/payments/funding-rail";
import { creditStillUsedPaise } from "@/lib/payments/operations/credit-plan-return";
import {
  lateShares,
  quoteBookingRefund,
  requoteWithLateOutages,
  sessionsRefundedShort,
  type BookingRefundQuoteInput,
} from "@/lib/payments/operations/cancellation-policy";
import {
  REFUNDABLE_BALANCE_SELECT,
  owedBalancePaise,
} from "@/lib/payments/refundable-balance";
import { refundPaidForPaise } from "./class-series";
import { coverWithGoodwill } from "@/lib/payments/operations/goodwill-cost";
import { isSettleableVoidVerdict } from "./misses";
import { queuePartialCreditReturn } from "./plan-late-no-show-refund";
import {
  goodwillRoomPaise,
  PLAN_REFUND_SELECT,
  planAdvancesPaise,
} from "./plan-advances";
import { refundNamesSession } from "./plan-no-show-rules";
import { PLAN_SESSION_SELECT, planSessionPaise } from "./plan-session-price";
import { takenOffByName } from "./plan-refund";
import { LIVE_MENTORSHIP_STATUSES } from "./transitions";

export const PLAN_CANCEL_QUOTE_PREFIX = "plan-cancel-quote:";

const paise = z.number().int().nonnegative();
const count = z.number().int().nonnegative();
const planCancelQuoteSchema = z.object({
  paymentId: z.string(),
  /** Sessions the quote already priced in full: each outage, and each the expert missed. */
  outageVoidIds: z.array(z.string()),
  quote: z.object({
    policy: z.object({
      policyId: z.string().nullable(),
      source: z.enum(["PLATFORM", "ORG"]),
      version: z.number(),
      tiers: z.array(
        z.object({ hoursBefore: z.number(), refundPct: z.number() }),
      ),
      expertInitiatedPct: z.number(),
    }),
    hoursUntilNextSession: z.number().nullable(),
    slotsTotal: count,
    sessionsRemaining: count,
    isMentorship: z.literal(true),
    isExpertInitiated: z.literal(false),
    isFreeCreditFunded: z.boolean(),
    grossPaise: paise,
    refundablePaise: paise,
    sessionsTotal: count,
    sessionsRefunded: count,
    sessionsCompleted: count,
    scheduledStarts: z.array(
      z.object({ startsAt: z.number(), noticeAt: z.number() }),
    ),
    alreadyRefundedPaise: paise,
    outageVoids: count,
    expertAbsentVoids: count.optional(),
    nowMs: z.number(),
    payers: planPayersSchema.optional(),
  }) satisfies z.ZodType<BookingRefundQuoteInput>,
});
type PlanCancelQuote = z.infer<typeof planCancelQuoteSchema>;

/** Stores what a cancel on the plan's own terms priced, in the cancel's transaction. */
export async function recordPlanCancelQuote(
  tx: Tx,
  {
    appointmentId,
    ...priced
  }: {
    appointmentId: string;
    paymentId: string;
    outageVoidIds: string[];
    quote: BookingRefundQuoteInput;
  },
): Promise<void> {
  const context: Prisma.InputJsonObject = planCancelQuoteSchema.parse(priced);
  await recordSystemEvent({
    db: tx,
    strict: true,
    category: "BOOKING",
    severity: "INFO",
    message: "Plan cancel priced",
    context,
    correlationId: `${PLAN_CANCEL_QUOTE_PREFIX}${appointmentId}`,
  });
}

async function readPlanCancelQuote(
  tx: Pick<Tx, "systemEvent">,
  appointmentId: string,
): Promise<PlanCancelQuote | null> {
  const row = await tx.systemEvent.findFirst({
    where: { correlationId: `${PLAN_CANCEL_QUOTE_PREFIX}${appointmentId}` },
    orderBy: { createdAt: "desc" },
    select: { context: true },
  });
  return row ? planCancelQuoteSchema.parse(row.context) : null;
}

/** A session its plan owes in full whatever the terms, by a verdict that stands. */
export const isRuledOwedInFull = (o: PricedSession): boolean =>
  o.outcome !== null && isOwedInFull(o.outcome) && isSettleableVoidVerdict(o);

/**
 * Those of `unheld`, a cancelled plan's counted sessions that were not held, which the learner cancelled too late for a
 * full refund: for each, the share it got back, in basis points. None for a plan closed any other way. A session ruled
 * since then as owed in full is not one of them.
 */
export async function sessionsCancelledLate(
  tx: Pick<Tx, "systemEvent">,
  appointmentId: string,
  sessions: readonly PricedSession[],
  unheld: readonly string[],
  readAs?: ReadonlyMap<string, SessionReading>,
): Promise<number[]> {
  const cancel = await readPlanCancelQuote(tx, appointmentId);
  if (!cancel) return [];
  const { quote } = cancel;
  const close = { at: new Date(quote.nowMs), cancel };
  const owedInFull = sessions.filter((o) =>
    readAs?.has(o.id) ? readAs.get(o.id) === "owed" : isRuledOwedInFull(o),
  );
  const refundedShort = sessionsRefundedShort({
    ...quote,
    outageVoids:
      quote.outageVoids +
      owedInFull.filter((o) => pricedAs(o, close) === "void").length,
  });
  return lateShares(
    {
      unheld: unheld.length,
      owedInFull: owedInFull.filter((o) => unheld.includes(o.id)).length,
      scheduled: quote.scheduledStarts.length,
    },
    refundedShort,
  );
}

const RUINED_SELECT = {
  id: true,
  startsAt: true,
  endsAt: true,
  completionStatus: true,
  voidedAt: true,
  outcome: true,
  outcomeConfirmedAt: true,
} satisfies Prisma.AppointmentOccurrenceSelect;

type RuinedSession = Prisma.AppointmentOccurrenceGetPayload<{
  select: typeof RUINED_SELECT;
}>;

type PricedSession = Pick<
  RuinedSession,
  "id" | "completionStatus" | "voidedAt" | "outcome" | "outcomeConfirmedAt"
>;

/** When the plan closed, and the learner's cancel quote when that is what closed it. */
export interface PlanClose {
  at: Date;
  cancel: PlanCancelQuote | null;
}

/** The close of a cancelled or completed plan; null while it is live. */
export async function readPlanClose(
  tx: Pick<Tx, "systemEvent" | "bookingStatusHistory">,
  plan: { mentorshipId: string; status: AppointmentStatus },
  appointmentId: string,
): Promise<PlanClose | null> {
  if (LIVE_MENTORSHIP_STATUSES.includes(plan.status)) return null;
  const cancel =
    plan.status === "CANCELLED"
      ? await readPlanCancelQuote(tx, appointmentId)
      : null;
  if (cancel) return { at: new Date(cancel.quote.nowMs), cancel };
  const closed = await tx.bookingStatusHistory.findFirst({
    where: {
      entity: "MENTORSHIP",
      entityId: plan.mentorshipId,
      toStatus: plan.status,
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: { createdAt: true },
  });
  return closed ? { at: closed.createdAt, cancel: null } : null;
}

/**
 * How the close had priced a session it did not know was ruined: `void` under another verdict, or `held`, which it
 * counts one still waiting for its verdict as. Null when it was still ahead, known as an outage, or returned at its
 * full share.
 */
function pricedAs(
  occ: PricedSession,
  close: PlanClose,
): "void" | "held" | null {
  const { cancel } = close;
  if (occ.completionStatus === "CANCELLED") return null;
  if (
    !occ.voidedAt ||
    occ.voidedAt > close.at ||
    !isSettleableVoidVerdict(occ)
  ) {
    return "held";
  }
  return cancel && !cancel.outageVoidIds.includes(occ.id) ? "void" : null;
}

/** The rulings a plan's cancel refunds in full whatever its terms say. */
export const isOwedInFull = (outcome: string): boolean =>
  outcome === "PLATFORM_OUTAGE" || outcome === "HOST_ABSENT";

export type LateOutageShortfall =
  /** The close returned this session at its full share, or it was never part of the plan's price. */
  | { kind: "not-priced" }
  /** Nothing is left to pay for this session. */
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
    select: {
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
    },
  });
  if (!payment) return { kind: "whole" };
  const live = payment.refunds.filter(
    (r) => r.status === "SUCCEEDED" || r.status === "PENDING",
  );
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
  /** What the plan owed at its close, on top of what the close knew, with `sessions` ruined; before anything given back. */
  const owing = (ruined: readonly RuinedSession[]) => {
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
          sessions,
          closedAt: close.at,
        }),
      requoted,
    );
  };
  const owingAll =
    owing([...others, occ]) + withThis.adjustPaise - countedPaise;
  const adds = owingAll - owing(others) - without.adjustPaise + countedPaise;
  if (credit) {
    if (adds <= 0 || (await creditStillUsedPaise(tx, payment.id)) <= 0) {
      return { kind: "whole" };
    }
    return { kind: "credit", paymentId: payment.id };
  }
  const lateIds = others.map((o) => o.id);
  const ofOthers = (key: string) =>
    lateIds.some((id) => refundNamesSession(key, id));
  const paidFor = (names: (key: string) => boolean) =>
    live.reduce((sum, r) => sum + refundPaidForPaise(r, payment.id, names), 0);
  const paidForThis = paidFor((key) => refundNamesSession(key, occ.id));
  const paidForOthers =
    paidFor(ofOthers) +
    (marker && ofOthers(marker) && !live.some((r) => r.dedupeKey === marker)
      ? Number(payment.refundOwedPaise ?? 0)
      : 0);
  const byCancel = close.cancel
    ? quoteBookingRefund(close.cancel.quote).refundPaise
    : 0;
  const left =
    owingAll -
    byCancel -
    (close.cancel ? Number(payment.goodwillCoveredPaise) : 0) -
    // The learner's cancel had netted every advance; its quote is asked again before them, so they all come off here.
    planAdvancesPaise(payment.refunds, payment.id, {
      after: close.cancel ? undefined : close.at,
      except: (key) => refundNamesSession(key, occ.id) || ofOthers(key),
    }) -
    paidForThis -
    paidForOthers;
  const balance = owedBalancePaise(Number(payment.amountPaise), payment);
  const duePaise = Math.min(adds - paidForThis, left);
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
