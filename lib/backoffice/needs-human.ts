import { EarningsHoldReason, type AppointmentStatus } from "@prisma/client";
import { z } from "zod";
import { refundMetadataSchema } from "@/schemas/refund-metadata";

import prisma, { type Tx } from "@/lib/prisma";
import {
  OWED_ALREADY_HELD_PREFIX,
  topUpDoorKey,
} from "@/lib/payments/operations/top-up-record";
import {
  CLASS_END_UNRECORDED_PREFIX,
  SEAT_SHARE_UNRECORDED_PREFIX,
} from "@/lib/payments/operations/refund-purpose";
import {
  owedHeldContextSchema,
  TOP_UP_NETTED_PREFIX,
  TOP_UP_SETTLED_PREFIX,
  topUpNettedContextSchema,
} from "@/lib/payments/operations/top-up-attribution";
import {
  AWAITING_FIGURE_DISPUTE_WHERE,
  disputeAwaitsFigure,
  REFUNDABLE_BALANCE_SELECT,
  refundableBalancePaise,
} from "@/lib/payments/refundable-balance";
import { LAUNCH_TIMEZONE } from "@/lib/scheduling/weeklyUtcOffset";
import { formatDateLabel } from "@/lib/time/display";
import { occurrenceRefundKey } from "@/lib/booking/class-sessions";
import { SUPPORT_REFUND_SEND_GRACE_MS } from "@/lib/support/money-policy";
import { LIVE_SUBSCRIPTION_STATUSES } from "@/lib/booking/transitions";
import { subscriptionIsOver } from "@/lib/booking/entitlement";
import { handTopUpCopy } from "@/lib/payments/operations/refund-owed";
import {
  MAX_REFUND_OWED_ATTEMPTS,
  SESSION_REFUND_FAILED_PREFIX,
} from "@/lib/payments/operations/owed-refund-failure";
import {
  paymentReturnsSession,
  SESSION_RETURNS_SELECT,
} from "@/lib/booking/session-number-refunds";
import {
  DISPUTE_FIGURE_MISMATCH_PREFIX,
  DISPUTE_INACTIVE_FOR_GATING,
} from "@/lib/payments/dispute-status";
import { PLAN_TITLE_SELECT, planTitle } from "@/lib/support/case-read";
import {
  openUnrecordedShareEvents,
  unrecordedShareRowOf,
} from "./unrecorded-share";
import { formatCurrencyAmount } from "@/utils/formatting";
import { PARTIAL_CREDIT_CLOSED_PREFIX } from "@/lib/payments/operations/credit-plan-return";
import { isPartialCreditReturn } from "@/lib/payments/utils/refund-balance";
import {
  INCIDENT_NO_SHOW_CLAIM_PREFIX,
  INCIDENT_UNDATED_SEAT_PREFIX,
  INCIDENT_REFUND_KEY_PREFIX,
} from "@/lib/booking/incident-keys";
import {
  DISPUTE_LOST_KEY_PREFIX,
  returnsUndeliveredSessionsOf,
} from "@/lib/booking/class-series";
import {
  liveSeatShareMessages,
  seatShareRowKey,
} from "@/lib/payments/operations/seat-share-row";

/** #1834 — the settle sweep's key for a paid seat still HELD at settle time. */
export const HELD_PAID_SEAT_PREFIX = "held-paid-seat:";

const partialReturnSessions = z.object({
  sessions: z.number().int().positive(),
});

/** How many sessions' credit a partial return gave back; one when it does not say. */
const sessionsReturned = (metadata: unknown): number => {
  const parsed = partialReturnSessions.safeParse(metadata);
  return parsed.success ? parsed.data.sessions : 1;
};

/**
 * A partial-credit item leaves the needs-human queue only when it was answered: an ops credit return after it,
 * each return answering the oldest unanswered items it postdates (as many as the sessions it returned; a return
 * names no session), an ops "no credit owed" close of the payment after it, or no credit still consumed.
 */
export async function dropSettled<
  T extends { createdAt: Date; paymentId: string | null },
>(items: T[]): Promise<T[]> {
  const ids = [
    ...new Set(items.flatMap((i) => (i.paymentId ? [i.paymentId] : []))),
  ];
  if (ids.length === 0) return items;
  const [returns, usages, closes] = await Promise.all([
    prisma.refund.findMany({
      where: { paymentId: { in: ids }, status: "SUCCEEDED" },
      select: { paymentId: true, createdAt: true, metadata: true },
    }),
    prisma.referralCreditUsage.findMany({
      where: { paymentId: { in: ids } },
      select: { paymentId: true, amountPaise: true },
    }),
    prisma.systemEvent.findMany({
      where: {
        correlationId: {
          in: ids.map((id) => `${PARTIAL_CREDIT_CLOSED_PREFIX}${id}`),
        },
      },
      select: { correlationId: true, createdAt: true },
    }),
  ]);
  const stillUsed = new Map<string, number>();
  for (const u of usages) {
    stillUsed.set(
      u.paymentId,
      (stillUsed.get(u.paymentId) ?? 0) + Number(u.amountPaise),
    );
  }
  const answered = new Set<T>();
  const byAge = <R extends { createdAt: Date }>(rows: R[]) =>
    [...rows].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  for (const id of ids) {
    const open = byAge(items.filter((i) => i.paymentId === id));
    const partial = byAge(
      returns.filter(
        (r) => r.paymentId === id && isPartialCreditReturn(r.metadata),
      ),
    );
    for (const r of partial) {
      let sessions = sessionsReturned(r.metadata);
      for (const item of open) {
        if (sessions === 0) break;
        if (answered.has(item) || item.createdAt >= r.createdAt) continue;
        answered.add(item);
        sessions -= 1;
      }
    }
  }
  return items.filter((item) => {
    if (!item.paymentId) return true;
    const returnedSince = answered.has(item);
    const closedSince = closes.some(
      (c) =>
        c.correlationId ===
          `${PARTIAL_CREDIT_CLOSED_PREFIX}${item.paymentId}` &&
        c.createdAt > item.createdAt,
    );
    return (
      !returnedSince && !closedSince && (stillUsed.get(item.paymentId) ?? 0) > 0
    );
  });
}

/**
 * #1834 — a held paid seat leaves the queue only when a refund keyed to its
 * own occurrence and payment (`occ:<occurrence>:pay:<payment>`) is pending or done.
 */
export async function dropAnsweredHeldSeats<
  T extends { paymentId: string | null; occurrenceId: string | null },
>(items: T[]): Promise<T[]> {
  const keyOf = (i: T) =>
    i.paymentId && i.occurrenceId
      ? occurrenceRefundKey(i.occurrenceId, i.paymentId)
      : null;
  const keys = items.flatMap((i) => keyOf(i) ?? []);
  if (keys.length === 0) return items;
  const answered = await prisma.refund.findMany({
    where: {
      dedupeKey: { in: keys },
      status: { in: ["PENDING", "SUCCEEDED"] },
    },
    select: { dedupeKey: true },
  });
  const done = new Set(answered.map((r) => r.dedupeKey));
  return items.filter((i) => {
    const key = keyOf(i);
    return !key || !done.has(key);
  });
}

/**
 * A failed session refund leaves the queue once its session has a live refund or
 * owed marker again on its payment, under any occurrence that carried its number,
 * a retry of the same key included. Three reads, whatever the number of items.
 */
async function dropRefundedSessions<
  T extends { paymentId: string | null; occurrenceId: string | null },
>(items: T[]): Promise<T[]> {
  const occurrenceIds = [
    ...new Set(items.flatMap((i) => (i.occurrenceId ? [i.occurrenceId] : []))),
  ];
  const paymentIds = [
    ...new Set(items.flatMap((i) => (i.paymentId ? [i.paymentId] : []))),
  ];
  if (occurrenceIds.length === 0 || paymentIds.length === 0) return items;
  const named = await prisma.appointmentOccurrence.findMany({
    where: { id: { in: occurrenceIds } },
    select: { id: true, appointmentId: true, ordinal: true },
  });
  if (named.length === 0) return items;
  const carriers = await prisma.appointmentOccurrence.findMany({
    where: {
      OR: named.map((o) => ({
        appointmentId: o.appointmentId,
        ordinal: o.ordinal,
      })),
    },
    select: { id: true, appointmentId: true, ordinal: true },
  });
  const payments = await prisma.payment.findMany({
    where: { id: { in: paymentIds } },
    select: { id: true, ...SESSION_RETURNS_SELECT },
  });
  return items.filter((item) => {
    const occurrence = named.find((o) => o.id === item.occurrenceId);
    const payment = payments.find((p) => p.id === item.paymentId);
    if (!occurrence || !payment) return true;
    const carried = new Set(
      carriers
        .filter(
          (c) =>
            c.appointmentId === occurrence.appointmentId &&
            c.ordinal === occurrence.ordinal,
        )
        .map((c) => c.id),
    );
    return !paymentReturnsSession(payment, carried);
  });
}

/** Rupees with Indian digit grouping: ₹1,50,000.00. */
const inr = (paise: number) => formatCurrencyAmount(paise, "INR");

const LIVE_DISPUTE = {
  status: { notIn: DISPUTE_INACTIVE_FOR_GATING },
} as const;

/** How long a decided dispute waits for its deducted figure before a person is asked. */
export const DISPUTE_FIGURE_WAIT_DAYS = 7;

/**
 * Owed refunds no automatic path will settle, read from the payments that
 * hold them: a marker that spent its attempts, or one a live dispute holds,
 * whether a booking change hit it or only the plan-end pass is waiting on it.
 * Listed until the marker clears.
 */
export async function readStuckOwedRefunds() {
  const rows = await prisma.payment.findMany({
    relationLoadStrategy: "join",
    where: {
      refundOwedKey: { not: null },
      deletedAt: null,
      OR: [
        { refundOwedAttempts: { gte: MAX_REFUND_OWED_ATTEMPTS } },
        { disputes: { some: LIVE_DISPUTE } },
      ],
    },
    orderBy: [{ refundOwedAt: "asc" }, { id: "asc" }],
    select: {
      id: true,
      createdAt: true,
      refundOwedKey: true,
      refundOwedPaise: true,
      refundOwedAt: true,
      refundOwedAttempts: true,
      disputes: { where: LIVE_DISPUTE, select: { id: true }, take: 1 },
      user: { select: { name: true } },
      appointment: { select: PLAN_TITLE_SELECT },
    },
  });
  return rows.map((row) => {
    const owed =
      row.refundOwedPaise === null
        ? "the full balance"
        : inr(Number(row.refundOwedPaise));
    const who = row.user?.name ?? "A buyer";
    const booking = row.appointment ? planTitle(row.appointment) : "a booking";
    const message = `${
      row.disputes.length > 0
        ? `${who} is owed a refund of ${owed} on ${booking} that a live dispute holds. Settle the dispute, then refund it by hand.`
        : `${who} is owed a refund of ${owed} on ${booking} that failed ${row.refundOwedAttempts} times. Refund it by hand.`
    } Its earnings stay held until this is settled.`;
    return {
      id: `stuck-owed:${row.id}`,
      message,
      createdAt: row.refundOwedAt ?? row.createdAt,
      paymentId: row.id,
      occurrenceId: null,
      unitPaise: null,
      kind: "stuck-owed-refund" as const,
      caseId: null,
      creditPlan: false,
    };
  });
}

/**
 * Disputes decided against the platform whose deducted figure has not arrived
 * seven days after the decision, read from the disputes themselves, one row
 * each, whether or not a refund is owed on the payment. Each carries the
 * dispute an operator records the figure on. Listed until the figure is recorded.
 */
export async function readDisputesAwaitingFigure(now = new Date()) {
  const cutoff = new Date(
    now.getTime() - DISPUTE_FIGURE_WAIT_DAYS * 86_400_000,
  );
  const rows = await prisma.dispute.findMany({
    relationLoadStrategy: "join",
    where: {
      ...AWAITING_FIGURE_DISPUTE_WHERE,
      decidedAt: { lte: cutoff },
    },
    orderBy: [{ decidedAt: "asc" }, { id: "asc" }],
    take: 500,
    select: {
      id: true,
      decidedAt: true,
      paymentId: true,
      payment: {
        select: {
          refundOwedKey: true,
          refundOwedPaise: true,
          user: { select: { name: true } },
          appointment: { select: PLAN_TITLE_SELECT },
        },
      },
    },
  });
  return rows.flatMap((row) => {
    const decidedOn = row.decidedAt;
    if (!decidedOn) return [];
    const who = row.payment.user?.name ?? "A buyer";
    const booking = row.payment.appointment
      ? planTitle(row.payment.appointment)
      : "a booking";
    const decided = formatDateLabel(decidedOn, { zone: LAUNCH_TIMEZONE });
    const record =
      "Read what the bank took on the gateway's dispute page and record it with Record the amount taken; the dispute is then settled on it once.";
    const owed = row.payment.refundOwedKey
      ? row.payment.refundOwedPaise === null
        ? "the full balance"
        : inr(Number(row.payment.refundOwedPaise))
      : null;
    const message = owed
      ? `${who} is owed a refund of ${owed} on ${booking}, which waits for what the bank took on a dispute decided against the platform on ${decided}; no figure has arrived in ${DISPUTE_FIGURE_WAIT_DAYS} days. ${record} The refund then goes out by itself, less that amount.`
      : `${who}'s dispute on ${booking} was decided against the platform on ${decided} with no figure for what the bank took, and none has arrived in ${DISPUTE_FIGURE_WAIT_DAYS} days: the booking stays frozen and the expert's earnings stay held until it is recorded. ${record}`;
    return [
      {
        id: `dispute-figure:${row.id}`,
        message,
        createdAt: new Date(
          decidedOn.getTime() + DISPUTE_FIGURE_WAIT_DAYS * 86_400_000,
        ),
        paymentId: row.paymentId,
        occurrenceId: null,
        unitPaise: null,
        kind: "dispute-awaiting-figure" as const,
        disputeRowId: row.id,
        caseId: null,
        creditPlan: false,
      },
    ];
  });
}

type EventRow = {
  id: string;
  message: string;
  context: unknown;
  createdAt: Date;
  correlationId: string | null;
};

const EVENT_SELECT = {
  id: true,
  message: true,
  context: true,
  createdAt: true,
  correlationId: true,
} as const;

/** A subscription paid in referral credit whose undelivered share waits on ops. */
const PARTIAL_CREDIT_PREFIX = "partial-credit:";

const eventFieldsSchema = z.object({
  paymentId: z.string().nullish().catch(null),
  occurrenceId: z.string().nullish().catch(null),
  unitPaise: z.number().int().nullish().catch(null),
});

/** The payment, occurrence and unit price a needs-human SystemEvent carries; a field of the wrong type reads as null. */
export function needsHumanEventFields(context: unknown): {
  paymentId: string | null;
  occurrenceId: string | null;
  unitPaise: number | null;
} {
  const parsed = eventFieldsSchema.safeParse(context);
  return {
    paymentId: (parsed.success && parsed.data.paymentId) || null,
    occurrenceId: (parsed.success && parsed.data.occurrenceId) || null,
    unitPaise: parsed.success ? (parsed.data.unitPaise ?? null) : null,
  };
}

function toItem(
  e: EventRow,
  kind:
    | "credit"
    | "held-paid-seat"
    | "incident-no-show-claim"
    | "incident-undated-seat"
    | "seat-share-unrecorded"
    | "dispute-figure-mismatch",
) {
  return {
    id: e.id,
    message: e.message,
    createdAt: e.createdAt,
    ...needsHumanEventFields(e.context),
    kind,
    caseId: null as string | null,
    /** An ended credit plan: ops may also answer that no credit is owed. */
    creditPlan:
      kind === "credit" &&
      (e.correlationId?.startsWith(PARTIAL_CREDIT_PREFIX) ?? false),
  };
}

type UnsentPlan = {
  id: string;
  status: AppointmentStatus;
  planEndsAt: Date | null;
  schedulingPeriodStartsAt: Date;
  schedulingTimezone: string;
  mentorshipPlan: { durationInMonths: number };
} | null;

/**
 * What ops must know about a session-count remedy's plan: a live plan gets the
 * sessions back on a void, and once over its end refund waits on this one; a
 * settled plan was paid without them, so the refund is still owed.
 */
function planNote(
  sessionsRemoved: number | null,
  plan: UnsentPlan,
  now: Date,
): string {
  if (!sessionsRemoved || !plan) return "";
  if (!LIVE_SUBSCRIPTION_STATUSES.includes(plan.status))
    return " The plan settled without these sessions, so this refund is still owed: retry it.";
  const back =
    sessionsRemoved === 1
      ? " 1 session goes back to the plan if you void this refund."
      : ` ${sessionsRemoved} sessions go back to the plan if you void this refund.`;
  if (!subscriptionIsOver(plan, now)) return back;
  return `${back} The plan end is waiting for this refund: retry it or void it.`;
}

/** The plan and refund refs behind a session-count remedy, for the item's details. */
function planRefs(
  sessionsRemoved: number | null,
  plan: UnsentPlan,
  recommendationId: string,
): string | null {
  if (!sessionsRemoved || !plan) return null;
  return `Plan ${plan.id} · refund ${recommendationId}`;
}

/**
 * Support remedies approved without a live refund: the refund was refused,
 * failed at the gateway, or never ran. Each needs a retry or a void on its case;
 * for a session-count remedy the note says what each does to the plan.
 */
export async function readUnsentSupportRefunds(now = new Date()) {
  const rows = await prisma.supportFinancialRecommendation.findMany({
    relationLoadStrategy: "join",
    where: {
      isApproved: true,
      decidedAt: {
        lte: new Date(now.getTime() - SUPPORT_REFUND_SEND_GRACE_MS),
      },
      OR: [
        { refundId: null },
        { refund: { status: { in: ["FAILED", "CANCELLED"] } } },
      ],
    },
    orderBy: { decidedAt: "desc" },
    take: 100,
    select: {
      id: true,
      caseId: true,
      paymentId: true,
      amountPaise: true,
      sessionsRemoved: true,
      decidedAt: true,
      createdAt: true,
      refund: { select: { status: true } },
      case: { select: { referenceNumber: true } },
      payment: {
        select: {
          appointment: {
            select: {
              mentorship: {
                select: {
                  id: true,
                  status: true,
                  planEndsAt: true,
                  schedulingPeriodStartsAt: true,
                  schedulingTimezone: true,
                  mentorshipPlan: { select: { durationInMonths: true } },
                },
              },
            },
          },
        },
      },
    },
  });
  return rows.map((row) => ({
    id: row.id,
    message: `Support case ${row.case.referenceNumber}: an approved refund of ${inr(Number(row.amountPaise))} ${row.refund ? "failed" : "was never sent"}. Retry or void it on the case.${planNote(row.sessionsRemoved, row.payment.appointment?.mentorship ?? null, now)}`,
    details: planRefs(
      row.sessionsRemoved,
      row.payment.appointment?.mentorship ?? null,
      row.id,
    ),
    createdAt: row.decidedAt ?? row.createdAt,
    paymentId: row.paymentId,
    occurrenceId: null,
    unitPaise: null,
    kind: "support-recommendation" as const,
    caseId: row.caseId,
  }));
}

/** The part of a hand refund that settled an owed marker first (`settleOwedByHand`). */
const settledOwedMetaSchema = refundMetadataSchema
  .pick({ settledOwed: true })
  .required();

/** Whether a key is a holding marker's own, or that marker given back under its `:restored:` key after a failed hand refund. */
function isHoldingKey(key: string, heldKeys: ReadonlySet<string>): boolean {
  if (heldKeys.has(key)) return true;
  for (const held of heldKeys) {
    if (key.startsWith(`${held}:restored:`)) return true;
  }
  return false;
}

/** What a refund paid toward top-ups: none of a holding refund, and none of a hand refund's share that settled one. */
function topUpPaidBy(
  refund: {
    dedupeKey: string | null;
    amountPaise: number | bigint;
    metadata: unknown;
  },
  heldKeys: ReadonlySet<string>,
): number {
  if (refund.dedupeKey && isHoldingKey(refund.dedupeKey, heldKeys)) return 0;
  const meta = settledOwedMetaSchema.safeParse(refund.metadata);
  const settledHeld =
    meta.success && isHoldingKey(meta.data.settledOwed.key, heldKeys)
      ? meta.data.settledOwed.settledPaise
      : 0;
  return Math.max(0, Number(refund.amountPaise) - settledHeld);
}

type OpenTopUp = {
  createdAt: Date;
  paymentId: string;
  heldKey: string;
  owedPaise: number;
};

/** Money that came off a top-up without a refund to it: all of it (`paise` null, settled inside a seat's share) or a dispute's return. */
type TopUpReduction = { ref: string; at: Date; paise: number | null };

/**
 * What each top-up still owes after the refunds that landed on its payment
 * since it was recorded: a refund under a top-up's own door key pays that
 * top-up first, and the rest goes to the payment's oldest open top-up first
 * (two losing doors on one payment each close on their own share). A
 * reduction comes off its top-up from its own time on, before any later refund.
 */
function stillOwedFifo(
  topUps: ReadonlyMap<string, OpenTopUp>,
  refunds: readonly {
    paymentId: string;
    createdAt: Date;
    dedupeKey: string | null;
    amountPaise: number | bigint;
    metadata: unknown;
  }[],
  reductions: readonly TopUpReduction[],
): Map<string, number> {
  const oldestFirst = [...topUps.entries()].sort(
    ([, a], [, b]) => a.createdAt.getTime() - b.createdAt.getTime(),
  );
  const still = new Map(oldestFirst.map(([ref, t]) => [ref, t.owedPaise]));
  const heldKeys = new Set(oldestFirst.map(([, t]) => t.heldKey));
  const byTime = [...refunds].sort(
    (a, b) => a.createdAt.getTime() - b.createdAt.getTime(),
  );
  const doorKeyOf = (ref: string, t: OpenTopUp) =>
    ref.slice(`${OWED_ALREADY_HELD_PREFIX}${t.paymentId}:`.length);
  const inOrder = [...reductions].sort(
    (a, b) => a.at.getTime() - b.at.getTime(),
  );
  let next = 0;
  const reduceUpTo = (at: Date | null) => {
    for (; next < inOrder.length; next += 1) {
      const { ref, at: reducedAt, paise } = inOrder[next];
      if (at !== null && reducedAt > at) break;
      const owes = still.get(ref);
      if (owes === undefined) continue;
      still.set(ref, paise === null ? 0 : Math.max(0, owes - paise));
    }
  };
  for (const refund of byTime) {
    reduceUpTo(refund.createdAt);
    let left = topUpPaidBy(refund, heldKeys);
    const ownFirst = [...oldestFirst].sort(
      ([refA, a], [refB, b]) =>
        Number(doorKeyOf(refB, b) === refund.dedupeKey) -
        Number(doorKeyOf(refA, a) === refund.dedupeKey),
    );
    for (const [ref, t] of ownFirst) {
      if (left <= 0) break;
      if (t.paymentId !== refund.paymentId || refund.createdAt <= t.createdAt)
        continue;
      const pays = Math.min(left, still.get(ref) ?? 0);
      still.set(ref, (still.get(ref) ?? 0) - pays);
      left -= pays;
    }
  }
  reduceUpTo(null);
  return still;
}

/** One held top-up as it stands: what it still owes and what its hold allows. */
export type TopUpStatus = {
  ref: string;
  createdAt: Date;
  paymentId: string;
  heldKey: string;
  /** Still owed to the buyer and refundable now: `unpaid` within the payment's balance; zero or less once refunds cover it. */
  owed: number;
  /** The obligation itself after refunds, settlements and netting, whatever the balance allows now. */
  unpaid: number;
  /** Unpaid while a dispute decided against the platform has no figure: nothing is refunded and no hold released until it arrives. */
  awaitsFigure: boolean;
  /** An older refund still stamped on the payment, which a hand refund settles first. */
  older: number;
  /** Its OPERATOR hold is still active. */
  holding: boolean;
  /** Another top-up on the same payment (so on the same earnings) is still unpaid. */
  otherUnpaid: boolean;
};

type TopUpDb = Pick<Tx, "systemEvent" | "payment" | "refund" | "earningsHold">;

/** Every held top-up recorded on these payments, as it stands, read on `db`. */
export async function topUpStatuses(
  db: TopUpDb,
  paymentIds: readonly string[],
): Promise<Map<string, TopUpStatus>> {
  const ids = [...new Set(paymentIds)];
  if (ids.length === 0) return new Map();
  const events = await db.systemEvent.findMany({
    where: {
      category: "PAYMENT",
      OR: ids.map((id) => ({
        correlationId: { startsWith: `${OWED_ALREADY_HELD_PREFIX}${id}:` },
      })),
    },
    orderBy: { createdAt: "asc" },
    select: EVENT_SELECT,
  });
  const first = new Map<string, OpenTopUp>();
  for (const e of events) {
    const ctx = owedHeldContextSchema.safeParse(e.context);
    if (!e.correlationId || !ctx.success || first.has(e.correlationId))
      continue;
    first.set(e.correlationId, { ...ctx.data, createdAt: e.createdAt });
  }
  if (first.size === 0) return new Map();
  const payments = await db.payment.findMany({
    where: { id: { in: ids } },
    select: {
      id: true,
      amountPaise: true,
      refundOwedKey: true,
      refundOwedPaise: true,
      ...REFUNDABLE_BALANCE_SELECT,
    },
  });
  const byPayment = new Map(payments.map((p) => [p.id, p]));
  const refunds = await db.refund.findMany({
    where: { paymentId: { in: ids }, status: { in: ["SUCCEEDED", "PENDING"] } },
    select: {
      paymentId: true,
      dedupeKey: true,
      createdAt: true,
      amountPaise: true,
      metadata: true,
    },
  });
  const activeHolds = await db.earningsHold.findMany({
    where: {
      reason: EarningsHoldReason.OPERATOR,
      sourceRef: { in: [...first.keys()] },
      releasedAt: null,
    },
    select: { sourceRef: true },
  });
  const held = new Set(activeHolds.map((h) => h.sourceRef));
  const settlements = await db.systemEvent.findMany({
    where: {
      category: "PAYMENT",
      correlationId: {
        in: [...first.keys()].map((ref) => `${TOP_UP_SETTLED_PREFIX}${ref}`),
      },
    },
    orderBy: { createdAt: "asc" },
    select: EVENT_SELECT,
  });
  const reductions = new Map<string, TopUpReduction>();
  for (const e of settlements) {
    const ref = e.correlationId?.slice(TOP_UP_SETTLED_PREFIX.length);
    if (!e.correlationId || !ref || reductions.has(e.correlationId)) continue;
    reductions.set(e.correlationId, { ref, at: e.createdAt, paise: null });
  }
  const nettings = await db.systemEvent.findMany({
    where: {
      category: "PAYMENT",
      OR: [...first.keys()].map((ref) => ({
        correlationId: { startsWith: `${TOP_UP_NETTED_PREFIX}${ref}:` },
      })),
    },
    orderBy: { createdAt: "asc" },
    select: EVENT_SELECT,
  });
  for (const e of nettings) {
    const ctx = topUpNettedContextSchema.safeParse(e.context);
    if (!e.correlationId || !ctx.success || reductions.has(e.correlationId))
      continue;
    reductions.set(e.correlationId, {
      ref: ctx.data.ref,
      at: e.createdAt,
      paise: ctx.data.nettedPaise,
    });
  }
  const still = stillOwedFifo(first, refunds, [...reductions.values()]);
  const statuses = new Map<string, TopUpStatus>();
  for (const [ref, t] of first) {
    const payment = byPayment.get(t.paymentId);
    const unpaid = still.get(ref) ?? 0;
    const owed = Math.min(
      unpaid,
      payment
        ? refundableBalancePaise(Number(payment.amountPaise), payment)
        : 0,
    );
    const older =
      payment?.refundOwedKey === t.heldKey && payment.refundOwedPaise !== null
        ? Number(payment.refundOwedPaise)
        : 0;
    statuses.set(ref, {
      ref,
      createdAt: t.createdAt,
      paymentId: t.paymentId,
      heldKey: t.heldKey,
      owed,
      unpaid,
      awaitsFigure:
        unpaid > 0 && (payment?.disputes.some(disputeAwaitsFigure) ?? false),
      older,
      holding: held.has(ref),
      otherUnpaid: false,
    });
  }
  for (const s of statuses.values()) {
    s.otherUnpaid = [...statuses.values()].some(
      (o) =>
        o.ref !== s.ref &&
        o.paymentId === s.paymentId &&
        (o.owed > 0 || o.awaitsFigure),
    );
  }
  return statuses;
}

/**
 * The dispute's key of a lost seat's share recorded behind an incident's owed
 * refund in the last {@link OWED_HELD_WINDOW_DAYS} days, which the refund sweep
 * stamps once that refund is made; null for any other top-up, and for one
 * older than that, which is refunded by hand.
 */
export function followedDisputeShareKey(
  s: Pick<TopUpStatus, "ref" | "paymentId" | "heldKey" | "createdAt">,
  now: Date,
): string | null {
  if (
    s.createdAt.getTime() <
    now.getTime() - OWED_HELD_WINDOW_DAYS * 86_400_000
  ) {
    return null;
  }
  const key = s.ref.slice(`${OWED_ALREADY_HELD_PREFIX}${s.paymentId}:`.length);
  return key.startsWith(DISPUTE_LOST_KEY_PREFIX) &&
    s.heldKey.startsWith(INCIDENT_REFUND_KEY_PREFIX)
    ? key
    : null;
}

/** The row's instruction: the top-up (behind any still-owed older refund), or its hold release. */
function topUpRowCopy(s: TopUpStatus, now: Date): string {
  if (s.awaitsFigure) {
    return "the top-up waits for the amount the bank took on a dispute; refund nothing by hand and keep its hold until that figure is recorded.";
  }
  if (s.owed <= 0) {
    return s.otherUnpaid
      ? "the top-up is settled; its hold is released once the other top-up on this payment is paid."
      : "the top-up is settled; release its hold.";
  }
  if (followedDisputeShareKey(s, now)) {
    return `the dispute's ${inr(s.owed)} is refunded automatically under its own key once the incident's refund ahead of it is made; refund nothing by hand.`;
  }
  const topUp = handTopUpCopy(s.owed, s.holding);
  if (s.older <= 0) return topUp;
  return `${topUp} The older refund of ${inr(s.older)} is still owed and a hand refund settles it first, so refund ${inr(s.owed + s.older)} in total.`;
}

/** The copy of a held row whose session is inside a parked seat's refund, which a person sizes on the seat's row. */
const INSIDE_PARKED_SEAT_COPY =
  "This session is inside the seat's refund left to a person; size it there.";
const INSIDE_ANSWERED_SEAT_COPY =
  "This session was inside the seat's refund left to a person, which an operator has answered from the seat's row; refund nothing more for it here.";

/** A held row's session inside a parked seat's refund: still open on the seat's row, or answered there. */
type ParkedSeat = "open" | "answered";

function topUpItem(
  s: TopUpStatus,
  now: Date,
  insideParkedSeat: ParkedSeat | null,
) {
  const parkedCopy =
    insideParkedSeat === "answered"
      ? INSIDE_ANSWERED_SEAT_COPY
      : INSIDE_PARKED_SEAT_COPY;
  return {
    id: `owed-held:${s.ref}`,
    message: `Payment ${s.paymentId} (${s.heldKey}): ${
      insideParkedSeat && s.owed > 0 ? parkedCopy : topUpRowCopy(s, now)
    }`,
    createdAt: s.createdAt,
    paymentId: s.paymentId,
    occurrenceId: null,
    unitPaise: null,
    /** The Issue-refund preset: the top-up, plus an older refund a hand refund settles first; null once only the hold is left. */
    amountPaise:
      s.owed > 0 &&
      !s.awaitsFigure &&
      !insideParkedSeat &&
      !followedDisputeShareKey(s, now)
        ? s.owed + s.older
        : null,
    /** The hold its release door takes, once the money is paid and no other top-up on the payment is open. */
    holdRef: s.ref,
    releasable: s.owed <= 0 && !s.awaitsFigure && s.holding && !s.otherUnpaid,
    kind: "owed-already-held" as const,
    caseId: null,
    creditPlan: false,
  };
}

/** Of these payments, those whose released seat's refund is or was left to a person: an answered share already holds the seat's undelivered sessions. */
async function parkedSeatPayments(
  paymentIds: readonly string[],
): Promise<Map<string, ParkedSeat>> {
  if (paymentIds.length === 0) return new Map();
  const events = await prisma.systemEvent.findMany({
    where: {
      correlationId: { in: [...new Set(paymentIds)].map(seatShareRowKey) },
    },
    select: { id: true, correlationId: true, context: true },
  });
  const open = new Set(
    (await openUnrecordedShareEvents(events)).map((e) => e.id),
  );
  return new Map(
    events.flatMap((e): [string, ParkedSeat][] =>
      e.correlationId
        ? [
            [
              e.correlationId.slice(SEAT_SHARE_UNRECORDED_PREFIX.length),
              open.has(e.id) ? "open" : "answered",
            ],
          ]
        : [],
    ),
  );
}

/** Held top-ups older than this leave the list unless their hold is still active; the runbook's triage query finds the rest. */
export const OWED_HELD_WINDOW_DAYS = 180;
const OWED_HELD_READ_LIMIT = 500;
/** Events read per page, and the most one read scans before saying more are waiting. */
const OWED_HELD_PAGE = 500;
const OWED_HELD_SCAN_CAP = 5_000;

/**
 * Doors whose refund another door's owed refund already held (first writer
 * wins). Open while money is still owed: refunds landed on the payment since
 * the event (oldest top-up first; never a holding refund, nor a hand refund's
 * share that settled one) cover less than the top-up, and the payment still has
 * a refundable balance. Any later refund on the payment counts, whatever its
 * reason. Once paid, the row asks for its own hold to be released. Settled
 * events are skipped before the display bound, so a reload always reaches the
 * next open one.
 */
export async function readOwedAlreadyHeld(
  now = new Date(),
  limit = OWED_HELD_READ_LIMIT,
) {
  const rows: ReturnType<typeof topUpItem>[] = [];
  const seen = new Set<string>();
  const collect = async (events: EventRow[]) => {
    const paymentIds = events.flatMap((e) => {
      const ctx = owedHeldContextSchema.safeParse(e.context);
      return ctx.success ? [ctx.data.paymentId] : [];
    });
    const statuses = await topUpStatuses(prisma, paymentIds);
    const parked = await parkedSeatPayments(paymentIds);
    for (const e of events) {
      const status = e.correlationId ? statuses.get(e.correlationId) : null;
      if (!status || seen.has(status.ref)) continue;
      seen.add(status.ref);
      const doorKey = topUpDoorKey(status.ref, status.paymentId);
      const insideParkedSeat =
        doorKey !== null &&
        returnsUndeliveredSessionsOf(doorKey, status.paymentId)
          ? (parked.get(status.paymentId) ?? null)
          : null;
      if (status.owed > 0 || status.holding)
        rows.push(topUpItem(status, now, insideParkedSeat));
    }
  };
  // A top-up whose hold is still active stays listed however old.
  const holdRefs = await prisma.earningsHold.findMany({
    where: {
      reason: EarningsHoldReason.OPERATOR,
      releasedAt: null,
      sourceRef: { startsWith: OWED_ALREADY_HELD_PREFIX },
    },
    distinct: ["sourceRef"],
    select: { sourceRef: true },
  });
  if (holdRefs.length > 0) {
    await collect(
      await prisma.systemEvent.findMany({
        where: { correlationId: { in: holdRefs.map((h) => h.sourceRef) } },
        orderBy: { createdAt: "asc" },
        select: EVENT_SELECT,
      }),
    );
  }
  // The window, oldest first, page by page until enough open rows are found.
  const window = {
    category: "PAYMENT",
    createdAt: {
      gte: new Date(now.getTime() - OWED_HELD_WINDOW_DAYS * 86_400_000),
    },
    correlationId: { startsWith: OWED_ALREADY_HELD_PREFIX },
  };
  let cursor: string | null = null;
  let scanned = 0;
  let exhausted = false;
  while (rows.length <= limit && scanned < OWED_HELD_SCAN_CAP) {
    const page: EventRow[] = await prisma.systemEvent.findMany({
      where: window,
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take: OWED_HELD_PAGE,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      select: EVENT_SELECT,
    });
    scanned += page.length;
    await collect(page);
    if (page.length < OWED_HELD_PAGE) {
      exhausted = true;
      break;
    }
    cursor = page[page.length - 1].id;
  }
  const shown = rows.slice(0, limit);
  if (exhausted && rows.length <= limit) return shown;
  return [
    ...shown,
    {
      id: "owed-held:more",
      message:
        "More held top-ups are waiting beyond these. Settle the rows above, then reload.",
      createdAt: now,
      paymentId: null,
      occurrenceId: null,
      unitPaise: null,
      amountPaise: null,
      holdRef: null,
      releasable: false,
      kind: "owed-already-held" as const,
      caseId: null,
      creditPlan: false,
    },
  ];
}

/**
 * #1771 K-5 — credit seats the automatic paths could not settle, plus (#1834)
 * paid seats still HELD at settle, plus approved support remedies with no live
 * refund, plus refunds another door's owed refund held. The Refunds tab lists these; #1527 — the Refunds nav badge counts the
 * same list, so it is the one reader.
 */
export async function readRefundNeedsHuman() {
  // Sequential reads: one pooled connection (PG_POOL_MAX=1) serialises them anyway.
  // A partial-credit row stays listed while its credit is still consumed,
  // however old: every row is read and settled ones dropped before any
  // ordering, so answered rows piling up never push an open one off the list.
  const creditEvents = await prisma.systemEvent.findMany({
    where: {
      OR: [
        { correlationId: { startsWith: PARTIAL_CREDIT_PREFIX } },
        {
          message: { contains: "CREDIT_SEAT_PARTIAL_RESTORE" },
          createdAt: { gte: new Date(Date.now() - 90 * 86_400_000) },
        },
      ],
    },
    orderBy: { createdAt: "asc" },
    select: EVENT_SELECT,
  });
  // #1834 — a held paid seat is a rare anomaly that stays listed until its own
  // refund lands, so this read has no age window and no shared cap.
  const heldEvents = await prisma.systemEvent.findMany({
    where: { correlationId: { startsWith: HELD_PAID_SEAT_PREFIX } },
    orderBy: { createdAt: "desc" },
    select: EVENT_SELECT,
  });
  const credit = await dropSettled(
    creditEvents.map((e) => toItem(e, "credit")),
  );
  const held = await dropAnsweredHeldSeats(
    heldEvents.map((e) => toItem(e, "held-paid-seat")),
  );
  // A failed session refund is listed under the held-seat kind, whose door refunds one session: the screen's kinds are a closed list.
  const failedSessionEvents = await prisma.systemEvent.findMany({
    where: { correlationId: { startsWith: SESSION_REFUND_FAILED_PREFIX } },
    orderBy: { createdAt: "desc" },
    select: EVENT_SELECT,
  });
  const failedSessions = await dropRefundedSessions(
    failedSessionEvents.map((e) => toItem(e, "held-paid-seat")),
  );
  // A dispute settled earlier on an amount its figure contradicts: a person posts the difference; listed for 90 days.
  const figureMismatches = await prisma.systemEvent.findMany({
    where: {
      correlationId: { startsWith: DISPUTE_FIGURE_MISMATCH_PREFIX },
      createdAt: { gte: new Date(Date.now() - 90 * 86_400_000) },
    },
    orderBy: { createdAt: "desc" },
    select: EVENT_SELECT,
  });
  // A no-show claim refunded and struck inside an incident: reviewed by hand, listed for 30 days.
  const incidentClaims = await prisma.systemEvent.findMany({
    where: {
      correlationId: { startsWith: INCIDENT_NO_SHOW_CLAIM_PREFIX },
      createdAt: { gte: new Date(Date.now() - 30 * 86_400_000) },
    },
    orderBy: { createdAt: "desc" },
    select: EVENT_SELECT,
  });
  // A class seat released before release times were recorded: an incident paid nothing on it; listed for 90 days.
  const undatedSeats = await prisma.systemEvent.findMany({
    where: {
      correlationId: { startsWith: INCIDENT_UNDATED_SEAT_PREFIX },
      createdAt: { gte: new Date(Date.now() - 90 * 86_400_000) },
    },
    orderBy: { createdAt: "desc" },
    select: EVENT_SELECT,
  });
  // A released seat's or a class end's refund left to a person, because a refund on its payment records no purpose; listed at any age until a person answers it, since nothing else records that money.
  const unrecordedEvents: EventRow[] = [];
  for (const prefix of [
    SEAT_SHARE_UNRECORDED_PREFIX,
    CLASS_END_UNRECORDED_PREFIX,
  ]) {
    unrecordedEvents.push(
      ...(await prisma.systemEvent.findMany({
        where: { correlationId: { startsWith: prefix } },
        orderBy: { createdAt: "desc" },
        select: EVENT_SELECT,
      })),
    );
  }
  const unrecordedShares = await openUnrecordedShareEvents(unrecordedEvents);
  // A parked seat's refunds and balance as they stand now, not as the door saw them.
  const live = await liveSeatShareMessages(prisma, unrecordedShares);
  const stuck = await readStuckOwedRefunds();
  const awaitingFigure = await readDisputesAwaitingFigure();
  const owedHeld = await readOwedAlreadyHeld();
  const unsent = await readUnsentSupportRefunds();
  const items = [
    ...credit,
    ...held,
    ...failedSessions,
    ...incidentClaims.map((e) => toItem(e, "incident-no-show-claim")),
    ...undatedSeats.map((e) => toItem(e, "incident-undated-seat")),
    ...unrecordedShares.map((e) => ({
      ...toItem(e, "seat-share-unrecorded"),
      message: (e.correlationId && live.get(e.correlationId)) ?? e.message,
      sharePaise: unrecordedShareRowOf(e)?.sharePaise ?? null,
    })),
    ...figureMismatches.map((e) => ({
      ...toItem(e, "dispute-figure-mismatch"),
      id: e.correlationId ?? e.id,
    })),
    ...stuck,
    ...awaitingFigure,
    ...owedHeld,
    ...unsent,
  ].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  return items;
}
