import {
  EarningsHoldReason,
  type AppointmentStatus,
  type DisputeStatus,
  type RefundStatus,
} from "@prisma/client";
import { z } from "zod";

import prisma, { type Tx } from "@/lib/prisma";
import {
  handRefundPaidSchema,
  OWED_ALREADY_HELD_PREFIX,
  topUpDoorKey,
} from "@/lib/payments/operations/top-up-record";
import {
  CLASS_END_UNRECORDED_PREFIX,
  MISSED_SESSION_UNDECIDED_PREFIX,
  namesKnownObligation,
  PARTIAL_CREDIT_PREFIX,
  SEAT_SHARE_UNRECORDED_PREFIX,
} from "@/lib/payments/operations/refund-purpose";
import {
  owedHeldContextSchema,
  TOP_UP_NETTED_PREFIX,
  TOP_UP_SETTLED_PREFIX,
  topUpNettedContextSchema,
  topUpSettledContextSchema,
} from "@/lib/payments/operations/top-up-attribution";
import {
  AWAITING_FIGURE_DISPUTE_WHERE,
  disputeAwaitsFigure,
  REFUNDABLE_BALANCE_SELECT,
  refundableBalancePaise,
} from "@/lib/payments/refundable-balance";
import { LAUNCH_TIMEZONE } from "@/lib/scheduling/weeklyUtcOffset";
import { formatDateLabel } from "@/lib/time/display";
import { SUPPORT_REFUND_SEND_GRACE_MS } from "@/lib/support/money-policy";
import { LIVE_MENTORSHIP_STATUSES } from "@/lib/booking/transitions";
import { mentorshipIsOver } from "@/lib/booking/entitlement";
import { handTopUpCopy } from "@/lib/payments/operations/refund-owed";
import {
  MAX_REFUND_OWED_ATTEMPTS,
  owedKeyBase,
  SESSION_REFUND_FAILED_PREFIX,
  wasLastTry,
} from "@/lib/payments/operations/owed-refund-failure";
import { bankRefundDue } from "@/lib/payments/operations/bank-refund";
import { readSlowRefundItems } from "./slow-refunds";
import {
  CARRIER_SELECT,
  paidSessionPart,
  paymentReturnsSession,
  readReturnedByEarlyEnd,
  sessionOutstandingPaise,
  SESSION_RETURNS_SELECT,
} from "@/lib/booking/session-number-refunds";
import {
  DISPUTE_FIGURE_MISMATCH_PREFIX,
  DISPUTE_INACTIVE_FOR_GATING,
} from "@/lib/payments/dispute-status";
import { PLAN_TITLE_SELECT, planTitle } from "@/lib/support/case-read";
import {
  liveUnrecordedShares,
  openUnrecordedShareEvents,
  unrecordedShareRowOf,
} from "./unrecorded-share";
import { formatCurrencyAmount } from "@/utils/formatting";
import { readFeeCreditItems, readUnusedOrgCreditItems } from "./fee-credits";
import { gatewayReceivables } from "@/lib/payments/ledger/gateway-receivable";
import { openCreditItems } from "@/lib/payments/operations/partial-credit";
import {
  INCIDENT_NO_SHOW_CLAIM_PREFIX,
  INCIDENT_UNDATED_SEAT_PREFIX,
  INCIDENT_REFUND_KEY_PREFIX,
} from "@/lib/booking/incident-keys";
import { refundPricePaise } from "@/lib/payments/billing/member-paid-record";
import {
  atSessionPrice,
  inPayersMoney,
  type PaidByMember,
} from "@/lib/payments/billing/paid-by-member";
import { DISPUTE_LOST_KEY_PREFIX } from "@/lib/booking/class-series";

/** #1834 — the settle sweep's key for a paid seat still HELD at settle time. */
export const HELD_PAID_SEAT_PREFIX = "held-paid-seat:";

/** A held paid seat or a failed session refund leaves the queue once its session is returned or owed under any key, by any occurrence that carried its number; one a hand refund paid a part of asks for no more than it still owes. Three reads, and the seats' once a part was paid. */
export async function dropRefundedSessions<
  T extends {
    paymentId: string | null;
    occurrenceId: string | null;
    unitPaise: number | null;
  },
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
  const appointmentIds = [...new Set(named.map((o) => o.appointmentId))];
  const carriers = await prisma.appointmentOccurrence.findMany({
    where: { appointmentId: { in: appointmentIds } },
    select: { ...CARRIER_SELECT, appointmentId: true },
  });
  const payments = await prisma.payment.findMany({
    where: { id: { in: paymentIds } },
    select: { id: true, amountPaise: true, ...SESSION_RETURNS_SELECT },
  });
  const returnedByEnd = new Map<
    string,
    Awaited<ReturnType<typeof readReturnedByEarlyEnd>>
  >();
  for (const id of appointmentIds) {
    const own = carriers.filter((c) => c.appointmentId === id);
    returnedByEnd.set(
      id,
      await readReturnedByEarlyEnd(prisma, id, payments, own),
    );
  }
  const open = items.flatMap((item) => {
    const occurrence = named.find((o) => o.id === item.occurrenceId);
    const payment = payments.find((p) => p.id === item.paymentId);
    if (!occurrence || !payment) return [{ item, partOf: null }];
    const { appointmentId, ordinal } = occurrence;
    const own = carriers.filter((c) => c.appointmentId === appointmentId);
    const carried = new Set(
      own.filter((c) => c.ordinal === ordinal).map((c) => c.id),
    );
    if (
      paymentReturnsSession(payment, carried) ||
      returnedByEnd.get(appointmentId)?.(payment.id, ordinal)
    ) {
      return [];
    }
    const partOf = paidSessionPart(payment, carried)
      ? { payment, ordinal, carriers: own }
      : null;
    return [{ item, partOf }];
  });
  const partlyPaid = open.flatMap((o) => o.partOf?.payment.id ?? []);
  const seats =
    partlyPaid.length > 0
      ? await prisma.appointmentParticipant.findMany({
          where: { paymentId: { in: partlyPaid } },
          select: { paymentId: true, sessionsSold: true },
        })
      : [];
  return open.map(({ item, partOf }) => {
    const seat = seats.find((s) => s.paymentId === partOf?.payment.id);
    if (!partOf || !seat || item.unitPaise === null) return item;
    const left = sessionOutstandingPaise({
      ...partOf,
      sessionsSold: seat.sessionsSold,
    });
    return { ...item, unitPaise: Math.min(item.unitPaise, left) };
  });
}

/** Rupees with Indian digit grouping: ₹1,50,000.00. */
const inr = (paise: number) => formatCurrencyAmount(paise, "INR");

const LIVE_DISPUTE = {
  status: { notIn: DISPUTE_INACTIVE_FOR_GATING },
} as const;

/** How long a decided dispute waits for its deducted figure before a person is asked. */
export const DISPUTE_FIGURE_WAIT_DAYS = 7;
/** The same on an organisation's own money: its new bookings are paused meanwhile, so a person looks after a day. */
export const ORG_DISPUTE_FIGURE_WAIT_DAYS = 1;

const DAY_MS = 86_400_000;
const figureWaitDays = (row: { organization: unknown }) =>
  row.organization ? ORG_DISPUTE_FIGURE_WAIT_DAYS : DISPUTE_FIGURE_WAIT_DAYS;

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
      amountPaise: true,
      paymentIntent: true,
      refundOwedKey: true,
      refundOwedPaise: true,
      refundOwedAt: true,
      refundOwedAttempts: true,
      paymentStatus: true,
      disputes: {
        select: {
          id: true,
          amountPaise: true,
          status: true,
          deductedAmountPaise: true,
        },
      },
      refunds: {
        orderBy: { createdAt: "desc" },
        select: {
          refundId: true,
          amountPaise: true,
          status: true,
          metadata: true,
          createdAt: true,
        },
      },
      user: { select: { name: true } },
      appointment: { select: PLAN_TITLE_SELECT },
    },
  });
  const priced = await atSessionPrice(prisma, rows);
  const item = (row: (typeof rows)[number]) => ({
    id: `stuck-owed:${row.id}`,
    createdAt: row.refundOwedAt ?? row.createdAt,
    paymentId: row.id,
    occurrenceId: null,
    unitPaise: null,
    kind: "stuck-owed-refund" as const,
    caseId: null,
    creditPlan: false,
  });
  return priced.map((row) => {
    const owedPaise =
      row.refundOwedPaise === null
        ? null
        : inPayersMoney(row, Number(row.refundOwedPaise));
    const owed = owedPaise === null ? "the full balance" : inr(owedPaise);
    const who = row.user?.name ?? "A buyer";
    const booking = row.appointment ? planTitle(row.appointment) : "a booking";
    if (owedPaise === 0 && row.paidByMember) {
      return {
        ...item(row),
        byBank: null,
        message: `${who} no longer owes all of their extra charge for ${booking}, and lowering it failed ${row.refundOwedAttempts} times. They have not paid, so nothing can be refunded by hand yet.`,
      };
    }
    const due = bankRefundDue(row);
    const byBank =
      "paise" in due
        ? { paymentId: row.id, name: who, amountPaise: due.paise }
        : null;
    return {
      ...item(row),
      message: `${who} is owed a refund of ${owed} on ${booking} ${stuckRefundStep(row, byBank !== null)} Its earnings stay held until this is settled.`,
      byBank,
    };
  });
}

const PAY_BY_BANK =
  "sk them for a bank account or UPI ID in their own name, pay it within 5 working days, then press I sent it.";

/** Why an owed refund waits for a person, and what they do next. */
function stuckRefundStep(
  row: {
    refundOwedAttempts: number;
    refundOwedAt: Date | null;
    disputes: { status: DisputeStatus; deductedAmountPaise: number | null }[];
    refunds: {
      refundId: string;
      status: RefundStatus;
      metadata: unknown;
      createdAt: Date;
    }[];
  },
  canPayByBank: boolean,
): string {
  if (
    row.disputes.some((d) => !DISPUTE_INACTIVE_FOR_GATING.includes(d.status))
  ) {
    return "that a live dispute holds. Settle the dispute, then refund it by hand.";
  }
  if (row.disputes.some(disputeAwaitsFigure)) {
    return "that waits for a dispute the bank decided against us. Record how much the bank took first; the refund is then less by that.";
  }
  const lastFailed = row.refunds.find((r) => r.status === "FAILED");
  if (lastFailed && wasLastTry(lastFailed)) {
    return `that Razorpay can’t send, because the payment is over six months old. ${
      canPayByBank
        ? `A${PAY_BY_BANK}`
        : "Another refund of this payment is still on its way, so wait for it before you pay this one."
    }`;
  }
  // A refund that failed before it was owed is nobody's to retry.
  const wasRetried = !(
    lastFailed &&
    row.refundOwedAt &&
    lastFailed.createdAt < row.refundOwedAt
  );
  const what = wasRetried
    ? `that failed ${row.refundOwedAttempts} times`
    : "that Razorpay did not send";
  const failed = `${what}. Refund it by hand.`;
  return canPayByBank
    ? `${failed} If Razorpay refuses it again, a${PAY_BY_BANK}`
    : failed;
}

/**
 * Disputes decided against the platform whose deducted figure has not arrived
 * seven days after the decision, or one day for an organisation's own money, read from the disputes themselves, one row
 * each, whether or not a refund is owed on the payment. Each carries the
 * dispute an operator records the figure on. Listed until the figure is recorded.
 */
export async function readDisputesAwaitingFigure(now = new Date()) {
  const decidedBefore = (days: number) => ({
    decidedAt: { lte: new Date(now.getTime() - days * DAY_MS) },
  });
  const rows = await prisma.dispute.findMany({
    relationLoadStrategy: "join",
    where: {
      ...AWAITING_FIGURE_DISPUTE_WHERE,
      OR: [
        decidedBefore(DISPUTE_FIGURE_WAIT_DAYS),
        {
          organizationId: { not: null },
          ...decidedBefore(ORG_DISPUTE_FIGURE_WAIT_DAYS),
        },
      ],
    },
    orderBy: [{ decidedAt: "asc" }, { id: "asc" }],
    take: 500,
    select: {
      id: true,
      decidedAt: true,
      paymentId: true,
      organization: { select: { name: true } },
      invoiceReceipt: {
        select: { invoice: { select: { invoiceNumber: true } } },
      },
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
    const { payment } = row;
    const waitDays = figureWaitDays(row);
    const who = payment?.user?.name ?? "A buyer";
    const booking = payment?.appointment
      ? planTitle(payment.appointment)
      : "a booking";
    const decided = formatDateLabel(decidedOn, { zone: LAUNCH_TIMEZONE });
    const record =
      "Read what the bank took on the gateway's dispute page and record it with Record the amount taken; the dispute is then settled on it once.";
    const lateFigure = `with no figure for what the bank took, and none has arrived in ${waitDays === 1 ? "a day" : `${waitDays} days`}`;
    let message: string;
    if (!payment) {
      const invoice = row.invoiceReceipt?.invoice.invoiceNumber;
      const what = invoice
        ? `the payment for invoice ${invoice}`
        : "a wallet top-up or a held payment";
      const from = row.organization ? ` from ${row.organization.name}` : "";
      const waits = row.organization
        ? "nothing is booked, and new bookings on its money are paused,"
        : "nothing is booked";
      message = `The dispute on ${what}${from} was decided against the platform on ${decided} ${lateFigure}: ${waits} until it is recorded. ${record}`;
    } else if (payment.refundOwedKey) {
      const owed =
        payment.refundOwedPaise === null
          ? "the full balance"
          : inr(Number(payment.refundOwedPaise));
      message = `${who} is owed a refund of ${owed} on ${booking}, which waits for what the bank took on a dispute decided against the platform on ${decided}; no figure has arrived in ${DISPUTE_FIGURE_WAIT_DAYS} days. ${record} The refund then goes out by itself, less that amount.`;
    } else {
      message = `${who}'s dispute on ${booking} was decided against the platform on ${decided} ${lateFigure}: the booking stays frozen and the expert's earnings stay held until it is recorded. ${record}`;
    }
    return [
      {
        id: `dispute-figure:${row.id}`,
        message,
        createdAt: new Date(decidedOn.getTime() + waitDays * DAY_MS),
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
    /** A queued partial credit return: ops may also answer that no credit is owed. */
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
  if (!LIVE_MENTORSHIP_STATUSES.includes(plan.status))
    return " The plan settled without these sessions, so this refund is still owed: retry it.";
  const back =
    sessionsRemoved === 1
      ? " 1 session goes back to the plan if you void this refund."
      : ` ${sessionsRemoved} sessions go back to the plan if you void this refund.`;
  if (!mentorshipIsOver(plan, now)) return back;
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

/** A part of a refund as the top-ups read it: for the one top-up held for `forKey`, or (null) for whichever is open. */
type TopUpPart = { forKey: string | null; paise: number };

/** Whether a key is a holding marker's own, or that marker given back under its `:restored:` key after a failed hand refund. */
function isHoldingKey(key: string, heldKeys: ReadonlySet<string>): boolean {
  if (heldKeys.has(key)) return true;
  for (const held of heldKeys) {
    if (key.startsWith(`${held}:restored:`)) return true;
  }
  return false;
}

/**
 * What a refund paid toward top-ups: none of a holding refund, and none of a
 * hand refund's share that settled one; a hand refund that names the top-up or
 * the session it pays (`paysTopUps`, `paysSession`) pays that one. A class seat's figure settles what it
 * includes of a top-up when it is sized, so on a class payment a refund that
 * names its obligation pays that one alone.
 */
function topUpPartsOf(
  refund: {
    paymentId: string;
    dedupeKey: string | null;
    amountPaise: number | bigint;
    metadata: unknown;
  },
  heldKeys: ReadonlySet<string>,
  onClassSeat: boolean,
): TopUpPart[] {
  const paise = Number(refund.amountPaise);
  if (refund.dedupeKey && isHoldingKey(refund.dedupeKey, heldKeys)) return [];
  if (
    onClassSeat &&
    refund.dedupeKey &&
    namesKnownObligation(refund.dedupeKey)
  ) {
    return [{ forKey: owedKeyBase(refund.dedupeKey), paise }];
  }
  const meta = handRefundPaidSchema.safeParse(refund.metadata);
  const {
    settledOwed,
    paysTopUps = [],
    paysSession,
  } = meta.success ? meta.data : {};
  const named: TopUpPart[] = paysTopUps.flatMap(({ ref, paise: named }) => {
    const forKey = topUpDoorKey(ref, refund.paymentId);
    return forKey ? [{ forKey, paise: named }] : [];
  });
  if (paysSession) {
    named.push({ forKey: paysSession.key, paise: paysSession.paise });
  }
  const settled = settledOwed?.settledPaise ?? 0;
  const holding = !!settledOwed && isHoldingKey(settledOwed.key, heldKeys);
  if (settledOwed && onClassSeat && !holding) {
    named.push({ forKey: owedKeyBase(settledOwed.key), paise: settled });
  }
  const spoken =
    named.reduce((sum, part) => sum + part.paise, 0) + (holding ? settled : 0);
  return [...named, { forKey: null, paise: Math.max(0, paise - spoken) }];
}

type OpenTopUp = {
  createdAt: Date;
  paymentId: string;
  heldKey: string;
  owedPaise: number;
};

/** Money that came off a top-up without a refund to it: all of it (`paise` null), the part a seat's figure took in, or a dispute's return. */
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
  classPayments: ReadonlySet<string>,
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
    const ownFirst = [...oldestFirst].sort(
      ([refA, a], [refB, b]) =>
        Number(doorKeyOf(refB, b) === refund.dedupeKey) -
        Number(doorKeyOf(refA, a) === refund.dedupeKey),
    );
    const parts = topUpPartsOf(
      refund,
      heldKeys,
      classPayments.has(refund.paymentId),
    );
    for (const { forKey, paise } of parts) {
      let left = paise;
      for (const [ref, t] of ownFirst) {
        if (left <= 0) break;
        if (t.paymentId !== refund.paymentId || refund.createdAt <= t.createdAt)
          continue;
        if (forKey !== null && doorKeyOf(ref, t) !== forKey) continue;
        const pays = Math.min(left, still.get(ref) ?? 0);
        still.set(ref, (still.get(ref) ?? 0) - pays);
        left -= pays;
      }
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
  /** Set where the booking's member paid all of it: the figures above are of its price, and a person sends the member's money. */
  paidByMember?: PaidByMember;
};

type TopUpDb = Pick<
  Tx,
  "systemEvent" | "payment" | "refund" | "earningsHold" | "overageEvent"
>;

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
  const orders = await db.payment.findMany({
    where: { id: { in: ids } },
    select: {
      id: true,
      amountPaise: true,
      paymentIntent: true,
      refundOwedKey: true,
      refundOwedPaise: true,
      appointment: { select: { classId: true } },
      ...REFUNDABLE_BALANCE_SELECT,
    },
  });
  const payments = await atSessionPrice(db, orders);
  const byPayment = new Map(payments.map((p) => [p.id, p]));
  const rows = await db.refund.findMany({
    where: { paymentId: { in: ids }, status: { in: ["SUCCEEDED", "PENDING"] } },
    select: {
      paymentId: true,
      dedupeKey: true,
      createdAt: true,
      amountPaise: true,
      metadata: true,
    },
  });
  const refunds = rows.map((r) => ({ ...r, amountPaise: refundPricePaise(r) }));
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
    if (!ref) continue;
    // One event a seat's figure: a door that sizes the same seat again settles only what the last one left.
    const ctx = topUpSettledContextSchema.safeParse(e.context);
    reductions.set(e.id, {
      ref,
      at: e.createdAt,
      paise:
        ctx.success && ctx.data.leftPaise > 0 ? ctx.data.settledPaise : null,
    });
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
  const still = stillOwedFifo(
    first,
    refunds,
    [...reductions.values()],
    new Set(payments.flatMap((p) => (p.appointment?.classId ? [p.id] : []))),
  );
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
      ...(payment?.paidByMember && { paidByMember: payment.paidByMember }),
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

/** The top-up and the older refund before it as a person sends them: a member's own money where they paid the booking whole, 0 while they have not. */
function sentByHand(s: TopUpStatus): Pick<TopUpStatus, "owed" | "older"> {
  const owed = inPayersMoney(s, s.owed);
  return { owed, older: inPayersMoney(s, s.owed + s.older) - owed };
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
  const { owed, older } = sentByHand(s);
  if (owed <= 0) {
    return "the learner has not paid their charge for this booking, so there is nothing to send. Refund it once they pay, or once the charge lapses and the booking's own payment carries the price.";
  }
  const topUp = handTopUpCopy(owed, s.holding);
  if (older <= 0) return topUp;
  return `${topUp} The older refund of ${inr(older)} is still owed and a hand refund settles it first, so refund ${inr(owed + older)} in total.`;
}

function topUpItem(s: TopUpStatus, now: Date) {
  const { owed, older } = sentByHand(s);
  return {
    id: `owed-held:${s.ref}`,
    message: `Payment ${s.paymentId} (${s.heldKey}): ${topUpRowCopy(s, now)}`,
    createdAt: s.createdAt,
    paymentId: s.paymentId,
    occurrenceId: null,
    unitPaise: null,
    /** The Issue-refund preset: the top-up, plus an older refund a hand refund settles first; null once only the hold is left. */
    amountPaise:
      owed > 0 && !s.awaitsFigure && !followedDisputeShareKey(s, now)
        ? owed + older
        : null,
    /** The hold its release door takes, once the money is paid and no other top-up on the payment is open. */
    holdRef: s.ref,
    releasable: s.owed <= 0 && !s.awaitsFigure && s.holding && !s.otherUnpaid,
    kind: "owed-already-held" as const,
    caseId: null,
    creditPlan: false,
  };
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
 * a refundable balance. Any later refund on the payment counts, but on a class
 * seat one that names its obligation pays only that. Once paid, the row asks for its own hold to be released. Settled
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
    for (const e of events) {
      const status = e.correlationId ? statuses.get(e.correlationId) : null;
      if (!status || seen.has(status.ref)) continue;
      seen.add(status.ref);
      if (status.owed > 0 || status.holding) rows.push(topUpItem(status, now));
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
  // A held paid seat is a rare anomaly listed until its session is returned, so this read has no age window and no shared cap.
  const heldEvents = await prisma.systemEvent.findMany({
    where: { correlationId: { startsWith: HELD_PAID_SEAT_PREFIX } },
    orderBy: { createdAt: "desc" },
    select: EVENT_SELECT,
  });
  const credit = await openCreditItems(
    prisma,
    creditEvents.map((e) => toItem(e, "credit")),
  );
  const held = await dropRefundedSessions(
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
  // Money the bank took twice stays listed until a person says what became of it. A dispute settled earlier on an
  // amount its figure contradicts books nothing: a person posts the difference, and it is listed for 90 days.
  const receivables = await gatewayReceivables(prisma);
  const receivableRef = (e: EventRow) =>
    e.correlationId?.slice(DISPUTE_FIGURE_MISMATCH_PREFIX.length) ?? "";
  const openReceivables = [...receivables].flatMap(([ref, paise]) =>
    paise > 0 ? [`${DISPUTE_FIGURE_MISMATCH_PREFIX}${ref}`] : [],
  );
  const figureMismatches = (
    await prisma.systemEvent.findMany({
      where: {
        OR: [
          { correlationId: { in: openReceivables } },
          {
            correlationId: { startsWith: DISPUTE_FIGURE_MISMATCH_PREFIX },
            createdAt: { gte: new Date(Date.now() - 90 * 86_400_000) },
          },
        ],
      },
      orderBy: { createdAt: "desc" },
      select: EVENT_SELECT,
    })
  ).filter((e) => receivables.get(receivableRef(e)) !== 0);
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
  // A released seat's or a class end's refund left to a person, because a refund on its payment records no purpose, or a session a cancelled class's expert missed; listed at any age until a person answers it, since nothing else records that money.
  const unrecordedEvents: EventRow[] = [];
  for (const prefix of [
    SEAT_SHARE_UNRECORDED_PREFIX,
    CLASS_END_UNRECORDED_PREFIX,
    MISSED_SESSION_UNDECIDED_PREFIX,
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
  // Each row's refunds, balance and cap as they stand now, not as the door saw them.
  const live = await liveUnrecordedShares(prisma, unrecordedShares);
  const stuck = await readStuckOwedRefunds();
  const awaitingFigure = await readDisputesAwaitingFigure();
  const owedHeld = await readOwedAlreadyHeld();
  const feeCredits = await readFeeCreditItems(prisma);
  const orgCredits = await readUnusedOrgCreditItems(prisma);
  const unsent = await readUnsentSupportRefunds();
  const slow = await readSlowRefundItems();
  const items = [
    ...credit,
    ...held,
    ...failedSessions,
    ...incidentClaims.map((e) => toItem(e, "incident-no-show-claim")),
    ...undatedSeats.map((e) => toItem(e, "incident-undated-seat")),
    ...unrecordedShares.map((e) => ({
      ...toItem(e, "seat-share-unrecorded"),
      message: live.get(e.id)?.message ?? e.message,
      sharePaise:
        (live.get(e.id) ?? unrecordedShareRowOf(e))?.sharePaise ?? null,
      share: live.get(e.id)?.share ?? null,
    })),
    ...figureMismatches.map((e) => ({
      ...toItem(e, "dispute-figure-mismatch"),
      id: e.correlationId ?? e.id,
      receivableRef: receivables.has(receivableRef(e))
        ? receivableRef(e)
        : null,
    })),
    ...stuck,
    ...awaitingFigure,
    ...owedHeld,
    ...feeCredits,
    ...orgCredits,
    ...unsent,
    ...slow,
  ].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  return items;
}
