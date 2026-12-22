/**
 * An outage found on a mentorship plan its learner already cancelled. The cancel stores the inputs of its quote;
 * the same quote asked again with the outage known says what the ruined session is still short of its full share.
 * It re-prices sessions the cancel counted as undelivered and never adds one, so no session is paid twice.
 */
import type { Prisma } from "@prisma/client";
import { z } from "zod";

import type { Tx } from "@/lib/prisma";
import { recordSystemEvent } from "@/lib/enterprise/system-events";
import { creditStillUsedPaise } from "@/lib/payments/operations/credit-plan-return";
import {
  requoteWithLateOutages,
  type BookingRefundQuoteInput,
  type LateOutages,
} from "@/lib/payments/operations/cancellation-policy";
import {
  REFUNDABLE_BALANCE_SELECT,
  owedBalancePaise,
} from "@/lib/payments/refundable-balance";
import { queuePartialCreditReturn } from "./plan-late-no-show-refund";
import { refundNamesSession } from "./plan-no-show-rules";
import { takenOffByName } from "./plan-refund";

const PLAN_CANCEL_QUOTE_PREFIX = "plan-cancel-quote:";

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

export type RuinedSession = Prisma.AppointmentOccurrenceGetPayload<{
  select: typeof RUINED_SELECT;
}> & { appointmentId: string };

/** How the cancel had priced a session: ended with no verdict, or void already; null when it was held, ahead, or known as an outage. */
function pricedAs(
  occ: Omit<RuinedSession, "appointmentId">,
  cancel: PlanCancelQuote,
): "ended" | "void" | null {
  if (occ.completionStatus === "CANCELLED") {
    const startsAt = occ.startsAt.getTime();
    return occ.endsAt.getTime() <= cancel.quote.nowMs &&
      cancel.quote.scheduledStarts.some((s) => s.startsAt === startsAt)
      ? "ended"
      : null;
  }
  const voidThen =
    occ.completionStatus === "VOIDED" &&
    !!occ.voidedAt &&
    occ.voidedAt.getTime() <= cancel.quote.nowMs;
  return voidThen && !cancel.outageVoidIds.includes(occ.id) ? "void" : null;
}

const lateOutagesOf = (
  sessions: readonly Omit<RuinedSession, "appointmentId">[],
  cancel: PlanCancelQuote,
): LateOutages => ({
  endedStarts: sessions
    .filter((o) => pricedAs(o, cancel) === "ended")
    .map((o) => o.startsAt.getTime()),
  voids: sessions.filter((o) => pricedAs(o, cancel) === "void").length,
});

export type LateOutageShortfall =
  /** The cancel did not price this session on the plan's terms. */
  | { kind: "not-priced" }
  /** The cancel, or a refund that names the session, already returned its share. */
  | { kind: "whole" }
  | { kind: "owed"; paymentId: string; userId: string; amountPaise: number }
  /** Referral credit cannot be split: queued for an operator on this transaction. */
  | { kind: "credit" };

/**
 * What `occ`, just found lost to a platform problem, is still owed on its cancelled plan, on top of the outages
 * found before it. The caller holds the booking's lock.
 */
export async function lateOutageShortfall(
  tx: Tx,
  occ: RuinedSession,
): Promise<LateOutageShortfall> {
  const cancel = await readPlanCancelQuote(tx, occ.appointmentId);
  if (!cancel || pricedAs(occ, cancel) === null) return { kind: "not-priced" };
  const payment = await tx.payment.findUnique({
    where: { id: cancel.paymentId },
    select: {
      id: true,
      userId: true,
      amountPaise: true,
      refundOwedKey: true,
      refunds: { select: { amountPaise: true, status: true, dedupeKey: true } },
      disputes: REFUNDABLE_BALANCE_SELECT.disputes,
    },
  });
  if (!payment) return { kind: "whole" };
  const paidByName = [
    payment.refundOwedKey,
    ...payment.refunds
      .filter((r) => r.status !== "FAILED" && r.status !== "CANCELLED")
      .map((r) => r.dedupeKey),
  ].some((key) => !!key && refundNamesSession(key, occ.id));
  if (paidByName) return { kind: "whole" };

  const others = await tx.appointmentOccurrence.findMany({
    where: {
      appointmentId: occ.appointmentId,
      id: { not: occ.id },
      outcome: "PLATFORM_OUTAGE",
    },
    select: RUINED_SELECT,
  });
  const takenOff = await takenOffByName(tx, payment.id, [
    occ.id,
    ...others.map((o) => o.id),
  ]);
  if (takenOff.has(occ.id)) return { kind: "whole" };
  const credit = cancel.quote.isFreeCreditFunded;
  // A credit plan has no cash price; a notional one says whether the session was left short.
  const input: BookingRefundQuoteInput = credit
    ? {
        ...cancel.quote,
        isFreeCreditFunded: false,
        grossPaise: cancel.quote.sessionsTotal * 10_000,
        refundablePaise: cancel.quote.sessionsTotal * 10_000,
      }
    : cancel.quote;
  const priced = (sessions: Omit<RuinedSession, "appointmentId">[]) =>
    requoteWithLateOutages(input, lateOutagesOf(sessions, cancel)).refundPaise;
  const known = others.filter((o) => !takenOff.has(o.id));
  const short = priced([...known, occ]) - priced(known);
  if (credit) {
    if (short <= 0 || (await creditStillUsedPaise(tx, payment.id)) <= 0) {
      return { kind: "whole" };
    }
    await queuePartialCreditReturn(tx, {
      paymentId: payment.id,
      appointmentId: occ.appointmentId,
      occurrenceId: occ.id,
      sessionsTotal: cancel.quote.sessionsTotal,
    });
    return { kind: "credit" };
  }
  const amountPaise = Math.min(
    short,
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
