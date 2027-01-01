/**
 * What a learner's cancel of a mentorship priced, stored with it, and which of its sessions that left paid for: asked
 * again when one of them is ruled later, and when the plan's extra charges are settled.
 */
import type { AppointmentStatus, Prisma } from "@prisma/client";
import { z } from "zod";

import { recordSystemEvent } from "@/lib/enterprise/system-events";
import {
  type BookingRefundQuoteInput,
  type LateShare,
  lateShares,
  type ScheduledStart,
  sessionsRefundedShort,
} from "@/lib/payments/operations/cancellation-policy";
import { planPayersSchema } from "@/lib/payments/operations/plan-payers";
import type { Tx } from "@/lib/prisma";
import { isSettleableVoidVerdict, voidFinalAt } from "./misses";
import { LIVE_MENTORSHIP_STATUSES } from "./transitions";

/** How a session is read in place of its row: kept by the plan, given back on its terms, or owed in full. */
export type SessionReading = "held" | "void" | "owed";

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
      z.object({
        sessionId: z.string().optional(),
        startsAt: z.number(),
        noticeAt: z.number(),
      }),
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
 * full refund, with the share each got back, in basis points. None for a plan closed any other way. A session ruled
 * since then as owed in full is not one of them.
 */
export async function sessionsCancelledLate(
  tx: Pick<Tx, "systemEvent">,
  appointmentId: string,
  sessions: readonly TimedSession[],
  unheld: readonly string[],
  readAs?: ReadonlyMap<string, SessionReading>,
): Promise<ReadonlyMap<string, number>> {
  const cancel = await readPlanCancelQuote(tx, appointmentId);
  if (!cancel) return new Map();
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
  const late = lateShares(
    {
      unheld: unheld.length,
      owedInFull: owedInFull.filter((o) => unheld.includes(o.id)).length,
      scheduled: quote.scheduledStarts.length,
    },
    refundedShort,
  );
  return namedShares(late, {
    sessions,
    unheld,
    priced: quote.scheduledStarts,
    owedInFull: new Set(owedInFull.map((o) => o.id)),
  });
}

/** The session a stored start priced; an older quote kept only its start, which a cancel leaves as it was. */
const sessionPriced = (
  start: ScheduledStart,
  sessions: readonly TimedSession[],
): string | undefined =>
  start.sessionId ??
  sessions.find((o) => o.startsAt.getTime() === start.startsAt)?.id;

/**
 * Gives each share to the session it was quoted for. One that had no time, or is not counted, names none of `unheld`:
 * it goes to the nearest session the quote did not price, and last to one owed in full.
 */
function namedShares(
  late: readonly LateShare[],
  plan: {
    sessions: readonly TimedSession[];
    unheld: readonly string[];
    priced: readonly ScheduledStart[];
    owedInFull: ReadonlySet<string>;
  },
): ReadonlyMap<string, number> {
  const left = new Set(plan.unheld);
  const shares = new Map<string, number>();
  const unnamed: number[] = [];
  for (const { session, bps } of late) {
    const id = session && sessionPriced(session, plan.sessions);
    if (id && left.delete(id)) shares.set(id, bps);
    else unnamed.push(bps);
  }
  const priced = new Set(
    plan.priced.map((start) => sessionPriced(start, plan.sessions)),
  );
  const startOf = new Map(
    plan.sessions.map((o) => [o.id, o.startsAt.getTime()]),
  );
  const rank = (id: string) => {
    if (plan.owedInFull.has(id)) return 3;
    if (priced.has(id)) return 2;
    return startOf.has(id) ? 0 : 1;
  };
  const rest = [...left].sort(
    (a, b) =>
      rank(a) - rank(b) || (startOf.get(a) ?? 0) - (startOf.get(b) ?? 0),
  );
  unnamed.forEach((bps, i) => {
    if (rest[i]) shares.set(rest[i], bps);
  });
  return shares;
}

export const RUINED_SELECT = {
  id: true,
  startsAt: true,
  endsAt: true,
  completionStatus: true,
  voidedAt: true,
  outcome: true,
  outcomeConfirmedAt: true,
} satisfies Prisma.AppointmentOccurrenceSelect;

export type RuinedSession = Prisma.AppointmentOccurrenceGetPayload<{
  select: typeof RUINED_SELECT;
}>;

export type PricedSession = Pick<
  RuinedSession,
  "id" | "completionStatus" | "voidedAt" | "outcome" | "outcomeConfirmedAt"
>;

type TimedSession = PricedSession & Pick<RuinedSession, "startsAt">;

/** When the plan closed, and the learner's cancel quote when that is what closed it. */
export interface PlanClose {
  at: Date;
  cancel: PlanCancelQuote | null;
}

/**
 * How the close had priced a session it did not know was ruined: `void` under another verdict, or `held`, which it
 * counts one still waiting for its verdict as. Null when it was still ahead, known as an outage, or returned at its
 * full share.
 */
export function pricedAs(
  occ: PricedSession,
  close: PlanClose,
): "void" | "held" | null {
  const { cancel } = close;
  if (occ.completionStatus === "CANCELLED") return null;
  // A verdict confirmed only after the close was still waiting when it priced the session.
  const finalAt = voidFinalAt(occ);
  if (!finalAt || finalAt > close.at) return "held";
  return cancel && !cancel.outageVoidIds.includes(occ.id) ? "void" : null;
}

/** The rulings a plan's cancel refunds in full whatever its terms say. */
export const isOwedInFull = (outcome: string): boolean =>
  outcome === "PLATFORM_OUTAGE" || outcome === "HOST_ABSENT";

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
