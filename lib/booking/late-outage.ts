/**
 * An outage found on a mentorship plan that has already closed: what the ruined session is still short of its full
 * share. The learner's cancel stores the inputs of its quote, and the same quote asked again with the outage known
 * says what the plan owed; a session the plan had held is owed its unit. Everything the payment already gave back
 * towards that comes off, whichever door sent it, so no session is paid twice.
 */
import type { AppointmentStatus, Prisma } from "@prisma/client";
import { z } from "zod";

import type { Tx } from "@/lib/prisma";
import { recordSystemEvent } from "@/lib/enterprise/system-events";
import { isFreeCreditIntent } from "@/lib/payments/funding-rail";
import { creditStillUsedPaise } from "@/lib/payments/operations/credit-plan-return";
import {
  quoteBookingRefund,
  requoteWithLateOutages,
  type BookingRefundQuoteInput,
} from "@/lib/payments/operations/cancellation-policy";
import { namesKnownObligation } from "@/lib/payments/operations/refund-purpose";
import { handRefundPaidSchema } from "@/lib/payments/operations/top-up-record";
import {
  REFUNDABLE_BALANCE_SELECT,
  owedBalancePaise,
} from "@/lib/payments/refundable-balance";
import {
  refundPaidForPaise,
  returnsUndeliveredSessionsOf,
} from "./class-series";
import { sessionShareOf } from "./entitlement";
import { queuePartialCreditReturn } from "./plan-late-no-show-refund";
import { refundNamesSession } from "./plan-no-show-rules";
import { takenOffByName } from "./plan-refund";
import { LIVE_SUBSCRIPTION_STATUSES } from "./transitions";

export const PLAN_CANCEL_QUOTE_PREFIX = "plan-cancel-quote:";

const paise = z.number().int().nonnegative();
const count = z.number().int().nonnegative();
const planCancelQuoteSchema = z.object({
  paymentId: z.string(),
  /** Sessions the quote already priced as lost to a platform problem. */
  outageVoidIds: z.array(z.string()),
  quote: z.object({
    policy: z.object({
      policyId: z.string().nullable(),
      source: z.enum(["PLATFORM", "ORG"]),
      version: z.number(),
      tiers: z.array(
        z.object({ hoursBefore: z.number(), refundPct: z.number() }),
      ),
      consultantInitiatedPct: z.number(),
    }),
    hoursUntilNextSession: z.number().nullable(),
    slotsTotal: count,
    sessionsRemaining: count,
    isSubscription: z.literal(true),
    isConsultantInitiated: z.literal(false),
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
    nowMs: z.number(),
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

const RUINED_SELECT = {
  id: true,
  startsAt: true,
  endsAt: true,
  completionStatus: true,
  voidedAt: true,
} satisfies Prisma.AppointmentOccurrenceSelect;

type RuinedSession = Prisma.AppointmentOccurrenceGetPayload<{
  select: typeof RUINED_SELECT;
}>;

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
  if (LIVE_SUBSCRIPTION_STATUSES.includes(plan.status)) return null;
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
 * How the close had priced a session it did not know was ruined: `ended` with no verdict, `void` under another
 * verdict, or `held`. Null when it was still ahead, known as an outage, or returned at its full share.
 */
function pricedAs(
  occ: RuinedSession,
  close: PlanClose,
): "ended" | "void" | "held" | null {
  const { cancel } = close;
  if (occ.completionStatus === "CANCELLED") {
    const startsAt = occ.startsAt.getTime();
    return occ.endsAt <= close.at &&
      cancel?.quote.scheduledStarts.some((s) => s.startsAt === startsAt)
      ? "ended"
      : null;
  }
  if (!occ.voidedAt || occ.voidedAt > close.at) return "held";
  return cancel && !cancel.outageVoidIds.includes(occ.id) ? "void" : null;
}

const PLAN_REFUND_SELECT = {
  amountPaise: true,
  status: true,
  dedupeKey: true,
  metadata: true,
  createdAt: true,
  supportRecommendation: { select: { sessionsRemoved: true } },
} satisfies Prisma.RefundSelect;
type PlanRefund = Omit<
  Prisma.RefundGetPayload<{ select: typeof PLAN_REFUND_SELECT }>,
  "amountPaise"
> & { amountPaise: number | bigint };

/**
 * What a refund sent by hand gave back beyond any obligation its key or its record names, with no session taken
 * off the plan: an advance on what the plan owes. Pure.
 */
function moneyOnlyPaise(refund: PlanRefund): number {
  const support = refund.supportRecommendation;
  if (
    support ? support.sessionsRemoved : namesKnownObligation(refund.dedupeKey)
  )
    return 0;
  const hand = handRefundPaidSchema.safeParse(refund.metadata);
  const recorded = hand.success
    ? (hand.data.settledOwed?.settledPaise ?? 0) +
      (hand.data.paysTopUps ?? []).reduce((sum, t) => sum + t.paise, 0)
    : 0;
  return Math.max(0, Number(refund.amountPaise) - recorded);
}

/**
 * What the plan already gave back towards what it owes at `close`: single sessions refunded under their own key,
 * and money-only refunds. The cancel nets support's from before it; every other close had netted them itself.
 */
function advancedPaise(
  refunds: readonly PlanRefund[],
  paymentId: string,
  close: PlanClose,
  lateIds: readonly string[],
): number {
  const ofLate = (key: string) =>
    lateIds.some((id) => refundNamesSession(key, id));
  return refunds.reduce((sum, r) => {
    const after = r.createdAt > close.at;
    const byName = close.cancel
      ? refundPaidForPaise(
          r,
          paymentId,
          (key) => returnsUndeliveredSessionsOf(key, paymentId) && !ofLate(key),
        )
      : 0;
    const counts = after || (close.cancel && r.supportRecommendation);
    return sum + byName + (counts ? moneyOnlyPaise(r) : 0);
  }, 0);
}

export type LateOutageShortfall =
  /** The close returned this session at its full share, or it was never part of the plan's price. */
  | { kind: "not-priced" }
  /** Nothing is left to pay for this session. */
  | { kind: "whole" }
  | { kind: "owed"; paymentId: string; userId: string; amountPaise: number }
  /** Referral credit cannot be split: queued for an operator on this transaction. */
  | { kind: "credit" };

/**
 * What `occ`, just found lost to a platform problem, is still owed by one payment of its closed plan: what the plan
 * owes for every such session, less all it gave back towards them, and never more than this session adds. The
 * caller holds the booking's lock.
 */
export async function lateOutageShortfall(
  tx: Tx,
  occ: RuinedSession & { appointmentId: string },
  close: PlanClose,
  plan: { paymentId: string; sessionsTotal: number },
): Promise<LateOutageShortfall> {
  if (pricedAs(occ, close) === null) return { kind: "not-priced" };
  const payment = await tx.payment.findUnique({
    where: { id: plan.paymentId },
    select: {
      id: true,
      userId: true,
      amountPaise: true,
      paymentIntent: true,
      refundOwedKey: true,
      refundOwedPaise: true,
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

  const outages = await tx.appointmentOccurrence.findMany({
    where: {
      appointmentId: occ.appointmentId,
      id: { not: occ.id },
      outcome: "PLATFORM_OUTAGE",
    },
    select: RUINED_SELECT,
  });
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
  // A credit plan has no cash price; a notional one says whether the session was left short.
  const grossPaise = credit
    ? plan.sessionsTotal * 10_000
    : Number(payment.amountPaise);
  /** What the plan owed at its close, on top of what the close knew, with `sessions` ruined; before anything given back. */
  const owing = (sessions: readonly RuinedSession[]) => {
    const as = (kind: ReturnType<typeof pricedAs>) =>
      sessions.filter((o) => pricedAs(o, close) === kind);
    const requoted = close.cancel
      ? requoteWithLateOutages(
          {
            ...close.cancel.quote,
            isFreeCreditFunded: false,
            grossPaise,
            refundablePaise: grossPaise,
            alreadyRefundedPaise: 0,
          },
          {
            endedStarts: as("ended").map((o) => o.startsAt.getTime()),
            voids: as("void").length,
          },
        ).refundPaise
      : 0;
    return (
      requoted +
      as("held").length * sessionShareOf(grossPaise, 1, plan.sessionsTotal)
    );
  };
  const adds = owing([...others, occ]) - owing(others);
  if (credit) {
    if (adds <= 0 || (await creditStillUsedPaise(tx, payment.id)) <= 0) {
      return { kind: "whole" };
    }
    await queuePartialCreditReturn(tx, {
      paymentId: payment.id,
      appointmentId: occ.appointmentId,
      occurrenceId: occ.id,
      sessionsTotal: plan.sessionsTotal,
    });
    return { kind: "credit" };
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
    owing([...others, occ]) -
    byCancel -
    advancedPaise(live, payment.id, close, [occ.id, ...lateIds]) -
    paidForThis -
    paidForOthers;
  const amountPaise = Math.min(
    adds - paidForThis,
    left,
    owedBalancePaise(Number(payment.amountPaise), payment),
  );
  return amountPaise > 0
    ? {
        kind: "owed",
        paymentId: payment.id,
        userId: payment.userId,
        amountPaise,
      }
    : { kind: "whole" };
}
