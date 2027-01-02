import {
  TYPED_CONFIRM_WORDS,
  needsTypedConfirmIn,
} from "@/lib/ui/typed-confirm";
import { Prisma, type PrismaPromise } from "@prisma/client";
import { z } from "zod";
import prisma from "@/lib/prisma";
import {
  DISPUTE_RESPONSE_LEAD_MS,
  PENDING_AGE_LIMITS_MS,
} from "@/lib/cron/pending-ages";
import { BOOKING_TITLE_SELECT, bookingTitleOf } from "@/lib/data/booking-title";
import type {
  PendingAges,
  SchedulingAges,
} from "@/lib/observability/betterstack-telemetry";
import {
  EMAIL_REPLAY_EXPLANATIONS,
  emailReplayRefusal,
} from "@/lib/email/replay-policy";
import { scrubStringValue } from "@/lib/observability/sentry-scrubber";
import { isTerminalWebhookError } from "@/lib/webhooks/event-log";
import { formatCurrencyAmount } from "@/utils/formatting";
import {
  DEAD_LETTER_BELL_WHERE,
  DEAD_LETTER_EMAIL_WHERE,
  PARKED_CAPTURE_WHERE,
  RESPONSE_DUE_DISPUTE_STATUSES,
  uncreditedTopUpWhere,
  STUCK_AUTO_REFUND_WHERE,
  parkedCaptureOrder,
  parkedCaptureSince,
} from "@/lib/backoffice/queue-predicates";
import {
  DUNNABLE_ORG_STATUSES,
  MAX_REMINDERS,
  REMINDER_INTERVAL_MS,
} from "@/lib/payments/billing/dunning-policy";
import {
  refundTicketDetails,
  slowRefundReason,
  slowRefundWhere,
} from "@/lib/backoffice/slow-refunds";
import { capturedAmountText } from "@/lib/payments/captured-amount";
import {
  consoleRefundStep,
  type ConsoleRefundStep,
} from "@/lib/payments/parked-capture-retry";
import {
  AUTO_REFUND_STUCK_PREFIX,
  MANUAL_RECOVERY_PREFIX,
  OVER_CAPTURE_NOTE,
} from "@/lib/payments/webhooks/auto-refund-marker";
import { UNAPPLIED_CAPTURE_STATE } from "@/lib/payments/webhooks/unapplied-capture";

/** Rows on one page of a queue. */
export const BACKLOG_PAGE_SIZE = 25;
const LAST_ERROR_MAX_CHARS = 200;

/** Queues listed with no Better Stack gauge: nothing clears them but an operator, so each is due at once. */
const UNGAUGED_LIMITS_MS = {
  refundedLiveBookings: 0,
  slowRefunds: 0,
  stuckAutoRefunds: 0,
  partlyReturned: 0,
  unappliedCaptures: 0,
  uncreditedTopUps: 0,
} as const;

/** A scheduling gauge has no queue here: its sweep clears it, and no row waits on an operator. */
export type AttentionQueueKey =
  | Exclude<keyof PendingAges, keyof SchedulingAges>
  | keyof typeof UNGAUGED_LIMITS_MS;

const LIMITS_MS: Readonly<Record<AttentionQueueKey, number>> = {
  ...PENDING_AGE_LIMITS_MS,
  ...UNGAUGED_LIMITS_MS,
};

/** The money runbooks on the default branch; a queue links the section that covers it. */
const RUNBOOKS_URL =
  "https://github.com/Practitionist/familiarise_web/blob/dev/docs/finance/70-operations/05-money-runbooks.md";

export interface AttentionLink {
  label: string;
  /** Relative to the console's base path, e.g. `money/refunds`. */
  path: string;
}

/** A parked capture's refund to source. */
export interface ParkedCaptureRefundAction {
  kind: "parkedCaptureRefund";
  gatewayPaymentId: string;
  /** What a click would send, in the capture's own currency, e.g. "₹500.00": the reserved amount for a resend. */
  heldText: string;
  /** What a click does, by the rule the refund door decides with; "waiting" disables the button. */
  step: Exclude<ConsoleRefundStep, "refunded">;
  /** The word the door requires for this capture, judged on its captured amount and currency. */
  confirmWord?: typeof TYPED_CONFIRM_WORDS.refund;
}

/** Puts a gateway event the retries gave up on back in line. */
export interface WebhookRequeueAction {
  kind: "webhookRequeue";
  webhookEventId: string;
}

/** Sends an email that gave up again, as it was rendered. */
export interface EmailRetryAction {
  kind: "emailRetry";
  emailId: string;
}

/** The one action a row offers in place. */
export type AttentionAction =
  ParkedCaptureRefundAction | WebhookRequeueAction | EmailRetryAction;

export interface AttentionItem {
  id: string;
  /** What the row is, in words. */
  state: string;
  /** Milliseconds past the item's due point; negative while a deadline is ahead. */
  ageMs: number;
  attempts: number | null;
  lastError: string | null;
  links: AttentionLink[];
  /** Why the row offers no action, where there is a reason to give. */
  note?: string;
  action?: AttentionAction;
}

export interface AttentionPage {
  /** One page of the queue, oldest first. */
  rows: AttentionItem[];
  /** Every item in the queue, on this page or not. */
  total: number;
  /** 1-based. */
  page: number;
}

export interface AttentionQueue {
  key: AttentionQueueKey;
  label: string;
  /** What the operator does about the queue. */
  todo: string;
  /** The runbook section that covers the queue, where the money runbooks have one. */
  runbookUrl: string | null;
  /** Ages count from a hard deadline, shown as "due in" or "overdue by". */
  deadline: boolean;
  /** Null when the read failed; the other queues still render. */
  items: AttentionPage | null;
}

interface QueueReads {
  /** One count per table the queue reads; the queue's size is their sum. */
  counts: (now: Date, limitMs: number) => PrismaPromise<unknown>[];
  /** Rows `skip` to `skip + take` of the queue, oldest first. */
  rows: (
    now: Date,
    limitMs: number,
    skip: number,
    take: number,
  ) => Promise<AttentionItem[]>;
}

interface AttentionSource extends QueueReads {
  key: AttentionQueueKey;
  label: string;
  todo: string;
  /** The heading anchor of the queue's section in the money runbooks. */
  runbook?: string;
  deadline?: true;
}

/** A queue over one table: its count and its pages share one `where`. */
function tableQueue<W, R>(table: {
  where: (now: Date, limitMs: number) => W;
  count: (where: W) => PrismaPromise<number>;
  find: (where: W, skip: number, take: number) => Promise<R[]>;
  item: (row: R, now: Date) => AttentionItem;
}): QueueReads {
  return {
    counts: (now, limitMs) => [table.count(table.where(now, limitMs))],
    rows: async (now, limitMs, skip, take) =>
      (await table.find(table.where(now, limitMs), skip, take)).map((row) =>
        table.item(row, now),
      ),
  };
}

/** An item with the value its table orders by, so pages of two tables merge. */
interface KeyedItem {
  key: number;
  item: AttentionItem;
}

const byKeyThenId = (a: KeyedItem, b: KeyedItem): number => {
  if (a.key !== b.key) return a.key - b.key;
  if (a.item.id === b.item.id) return 0;
  return a.item.id < b.item.id ? -1 : 1;
};

const before = (now: Date, ms: number) => new Date(now.getTime() - ms);
const lastError = (text: string | null): string | null =>
  text ? scrubStringValue(text).slice(0, LAST_ERROR_MAX_CHARS) : null;
/** A stored status as lower-case words. */
const words = (value: string): string => value.replace(/_/g, " ").toLowerCase();

/** A parked payout waits for a person to settle it, so the row says so instead of only "processing". */
const payoutStuckState = (p: {
  status: string;
  needsReconciliationAt: Date | null;
}): string =>
  p.needsReconciliationAt
    ? "no clear answer from RazorpayX, waiting for a person"
    : words(p.status);
const sentence = (text: string): string =>
  text.charAt(0).toUpperCase() + text.slice(1);

interface ParkedCaptureListed {
  gatewayPaymentId: string;
  gatewayOrderId: string | null;
  reason: keyof typeof UNAPPLIED_CAPTURE_STATE;
  currency: string;
  amountMinor: number;
  refundedMinor: number;
  takenBackMinor: number;
  status: "OPEN" | "REFUND_PENDING" | "REFUNDED";
  claimAmountMinor: number | null;
  claimedAt: Date | null;
  /** The capture's refunds pending at the gateway. */
  refunds: { amountMinor: number }[];
}

/** The row's action and what it says, from the rule the refund door decides with; no gateway read. */
function parkedCaptureAction(
  c: ParkedCaptureListed,
  now: Date,
): { state: string; action: ParkedCaptureRefundAction } {
  const step = consoleRefundStep(c, c.refunds.length, now);
  const held = c.amountMinor - c.refundedMinor - c.takenBackMinor;
  const action = (
    actionStep: ParkedCaptureRefundAction["step"],
    minor: number,
  ): ParkedCaptureRefundAction => ({
    kind: "parkedCaptureRefund",
    gatewayPaymentId: c.gatewayPaymentId,
    heldText: capturedAmountText(minor, c.currency),
    step: actionStep,
    ...(needsTypedConfirmIn(c.amountMinor, c.currency)
      ? { confirmWord: TYPED_CONFIRM_WORDS.refund }
      : {}),
  });
  if (step === "first_attempt" || step === "refunded") {
    return {
      state: UNAPPLIED_CAPTURE_STATE[c.reason],
      action: action("first_attempt", held),
    };
  }
  const reservedMinor = c.claimAmountMinor ?? held;
  if (step === "resend_attempt") {
    return {
      state: `Refund of ${capturedAmountText(reservedMinor, c.currency)} got no answer from Razorpay; sending it again cannot refund twice`,
      action: action("resend_attempt", reservedMinor),
    };
  }
  // A refund the database holds as pending, else the reservation still waiting for the gateway's answer.
  const pendingMinor =
    c.refunds.reduce((sum, r) => sum + r.amountMinor, 0) || reservedMinor;
  return {
    state: `Refund of ${capturedAmountText(pendingMinor, c.currency)} on its way at Razorpay`,
    action: action("waiting", pendingMinor),
  };
}

/** What was captured on which order, and what already went back. */
function parkedCaptureLine(c: ParkedCaptureListed): string {
  const captured = `${capturedAmountText(c.amountMinor, c.currency)} captured on order ${c.gatewayOrderId || "(none)"}`;
  const refunded =
    c.refundedMinor > 0
      ? `; ${capturedAmountText(c.refundedMinor, c.currency)} already refunded`
      : "";
  const takenBack =
    c.takenBackMinor > 0
      ? `; ${capturedAmountText(c.takenBackMinor, c.currency)} taken back by the bank`
      : "";
  return `${captured}${refunded}${takenBack}`;
}

const tracePayment = (id: string): AttentionLink => ({
  label: "Follow the money",
  path: `trace?kind=payment&id=${encodeURIComponent(id)}`,
});

const STUCK_PAYOUT_STATUSES = ["APPROVED", "PROCESSING"] as const;
const RETRYING = ["PENDING", "RETRY"] as const;

/**
 * Paid bookings with a session still SCHEDULED and the payer's seat not ended, whose SUCCEEDED
 * refunds cover the payment, at least one made outside the app: every app door stamps `metadata.source`.
 */
const REFUNDED_LIVE_BOOKINGS = Prisma.sql`
  SELECT p.id, max(r."createdAt") AS "refundedAt",
    (sum(r."amountPaise") FILTER (WHERE (r.metadata ->> 'source') IS NULL))::bigint AS "outsidePaise"
  FROM "Payment" p
  JOIN "Refund" r ON r."paymentId" = p.id
    AND r.status = 'SUCCEEDED' AND r."deletedAt" IS NULL
  WHERE p."paymentStatus" = 'SUCCEEDED' AND p."deletedAt" IS NULL AND p."amountPaise" > 0
    AND p.id IN (
      SELECT i."paymentId" FROM "Refund" i
      WHERE i.status = 'SUCCEEDED' AND i."deletedAt" IS NULL
        AND (i.metadata ->> 'source') IS NULL)
    AND EXISTS (
      SELECT 1 FROM "Appointment" a
      JOIN "AppointmentOccurrence" o ON o."appointmentId" = a.id
      WHERE a.id = p."appointmentId" AND a."deletedAt" IS NULL
        AND o."deletedAt" IS NULL AND o."completionStatus" = 'SCHEDULED')
    AND NOT EXISTS (
      SELECT 1 FROM "AppointmentParticipant" s
      WHERE s."appointmentId" = p."appointmentId" AND s."userId" = p."userId"
        AND s.status IN ('CANCELLED', 'REFUNDED'))
  GROUP BY p.id
  HAVING sum(r."amountPaise") >= p."amountPaise"`;

const OVER_CAPTURED_LIKE = `${MANUAL_RECOVERY_PREFIX} ${OVER_CAPTURE_NOTE}%`;

/**
 * Captures left to a person, or whose own refund gave up, of which only part went back: the two lists above drop them
 * at the first refund. A capture above the price keeps its surplus even when the whole price went back.
 */
const PARTLY_RETURNED = Prisma.sql`
  SELECT p.id, max(r."createdAt") AS "refundedAt",
    sum(r."amountPaise")::bigint AS "returnedPaise",
    bool_or(r.status = 'PENDING') AS "onItsWay"
  FROM "Payment" p
  JOIN "Refund" r ON r."paymentId" = p.id
    AND r.status IN ('PENDING', 'SUCCEEDED') AND r."deletedAt" IS NULL
  WHERE p."paymentStatus" = 'SUCCEEDED' AND p."deletedAt" IS NULL
    AND p."refundOwedKey" IS NULL
    AND (p.description LIKE ${`${MANUAL_RECOVERY_PREFIX}%`}
      OR p.description LIKE ${`${AUTO_REFUND_STUCK_PREFIX}%`})
    AND NOT EXISTS (
      SELECT 1 FROM "Dispute" d WHERE d."paymentId" = p.id
        AND d.status NOT IN ('WON', 'CLOSED', 'WARNING_CLOSED'))
  GROUP BY p.id
  HAVING sum(r."amountPaise") < p."amountPaise"
    OR (sum(r."amountPaise") = p."amountPaise"
      AND p.description LIKE ${OVER_CAPTURED_LIKE})`;

const partlyReturnedRowsSchema = z.array(
  z.object({
    id: z.string(),
    refundedAt: z.date(),
    returnedPaise: z.bigint().transform(Number),
    onItsWay: z.boolean(),
  }),
);

/** One page of the selection, oldest refund first, with what each payment was for. */
async function readPartlyReturned(skip: number, take: number) {
  const selected = partlyReturnedRowsSchema.parse(
    await prisma.$queryRaw(
      Prisma.sql`${PARTLY_RETURNED} ORDER BY "refundedAt" ASC, p.id ASC LIMIT ${take} OFFSET ${skip}`,
    ),
  );
  if (selected.length === 0) return [];
  const payments = await prisma.payment.findMany({
    where: { id: { in: selected.map((s) => s.id) } },
    select: {
      id: true,
      amountPaise: true,
      appointmentId: true,
      description: true,
    },
  });
  return selected.flatMap((s) => {
    const payment = payments.find((p) => p.id === s.id);
    return payment ? [{ ...s, payment }] : [];
  });
}

const refundedLiveRowsSchema = z.array(
  z.object({
    id: z.string(),
    refundedAt: z.date(),
    outsidePaise: z.bigint().transform(Number),
  }),
);
const countRowSchema = z.tuple([z.object({ total: z.number() })]);

/** The payments a window of the selection names, with the buyer and the booking's title. */
const findRefundedLivePayments = (ids: string[]) =>
  prisma.payment.findMany({
    where: { id: { in: ids } },
    select: {
      id: true,
      amountPaise: true,
      appointmentId: true,
      user: { select: { name: true } },
      appointment: { select: BOOKING_TITLE_SELECT },
    },
    relationLoadStrategy: "join",
  });

type RefundedLivePayment = Awaited<
  ReturnType<typeof findRefundedLivePayments>
>[number];

/** One page of the selection, oldest refund first, then the payments it names. */
async function readRefundedLiveBookings(
  skip: number,
  take: number,
): Promise<
  { payment: RefundedLivePayment; refundedAt: Date; outsidePaise: number }[]
> {
  const selected = refundedLiveRowsSchema.parse(
    await prisma.$queryRaw(
      Prisma.sql`${REFUNDED_LIVE_BOOKINGS} ORDER BY "refundedAt" ASC, p.id ASC LIMIT ${take} OFFSET ${skip}`,
    ),
  );
  if (selected.length === 0) return [];
  const payments = new Map(
    (await findRefundedLivePayments(selected.map((s) => s.id))).map((p) => [
      p.id,
      p,
    ]),
  );
  return selected.flatMap((s) => {
    const payment = payments.get(s.id);
    return payment
      ? [{ payment, refundedAt: s.refundedAt, outsidePaise: s.outsidePaise }]
      : [];
  });
}

const SEAT_TYPES = new Set<string>(["WEBINAR", "CLASS"]);

/** What happened and what to do: a seat ends with the host, any other booking through the platform cancel. */
function refundedLiveSentence(
  p: RefundedLivePayment,
  outsidePaise: number,
): string {
  const who = p.user.name?.trim() || "A buyer";
  const booking = p.appointment ? bookingTitleOf(p.appointment) : "a booking";
  const total = formatCurrencyAmount(p.amountPaise, "INR");
  const refunded =
    outsidePaise >= p.amountPaise
      ? `${who} was refunded ${total} in full outside the app for ${booking}`
      : `${who} was refunded ${total} in full for ${booking}, ${formatCurrencyAmount(outsidePaise, "INR")} of it outside the app`;
  return p.appointment && SEAT_TYPES.has(p.appointment.appointmentType)
    ? `${refunded}, and their seat is still confirmed. If the seat should end, ask the host to remove them; no further refund is due.`
    : `${refunded}, and the booking is still live. If it should end, cancel it from the booking's Actions; no further refund is due.`;
}

const stuckPayoutWhere = (now: Date, limitMs: number) => ({
  OR: [
    {
      status: { in: [...STUCK_PAYOUT_STATUSES] },
      updatedAt: { lte: before(now, limitMs) },
    },
    { status: "FAILED" as const },
  ],
});

/** A stored state the retries still own, against one they gave up on. */
const retryState = (status: string): string =>
  status === "DEAD_LETTER" ? "gave up" : "retry overdue";

/** The retry queues share one shape: overdue retries past the limit, and every row that gave up. */
const retryDue = (cutoff: Date) => [
  { status: { in: [...RETRYING] }, nextRetryAt: { lte: cutoff } },
  {
    status: { in: [...RETRYING] },
    nextRetryAt: null,
    createdAt: { lte: cutoff },
  },
];

/** Each money and delivery queue the gauges watch, in the order the page lists them; reads are bounded and read-only. */
const SOURCES: readonly AttentionSource[] = [
  {
    key: "refundsOwed",
    label: "Refunds we owe",
    todo: "Send each one from Refunds.",
    runbook: "3-a-refund-is-not-landing",
    ...tableQueue({
      where: (now, limitMs): Prisma.PaymentWhereInput => ({
        refundOwedKey: { not: null },
        deletedAt: null,
        refundOwedAt: { lte: before(now, limitMs) },
      }),
      count: (where) => prisma.payment.count({ where }),
      find: (where, skip, take) =>
        prisma.payment.findMany({
          where,
          orderBy: [{ refundOwedAt: "asc" }, { id: "asc" }],
          skip,
          take,
          select: {
            id: true,
            refundOwedAt: true,
            refundOwedAttempts: true,
            refundOwedReason: true,
          },
        }),
      item: (r, now) => ({
        id: r.id,
        state: "Refund owed",
        ageMs: now.getTime() - (r.refundOwedAt ?? now).getTime(),
        attempts: r.refundOwedAttempts,
        lastError: lastError(r.refundOwedReason),
        links: [
          tracePayment(r.id),
          { label: "Refunds", path: "money/refunds" },
        ],
      }),
    }),
  },
  {
    key: "parkedCaptures",
    label: "Paid, but the booking didn’t finish",
    todo: "Open the payment. With no booking, refund it. With one, fix the booking or refund it.",
    runbook: "1-a-buyer-paid-but-has-no-booking",
    ...tableQueue({
      where: () => PARKED_CAPTURE_WHERE,
      count: (where) => prisma.payment.count({ where }),
      find: (where, skip, take) =>
        prisma.payment.findMany({
          where,
          orderBy: parkedCaptureOrder("asc"),
          skip,
          take,
          select: {
            id: true,
            appointmentId: true,
            description: true,
            capturedAt: true,
            createdAt: true,
          },
        }),
      item: (p, now) => ({
        id: p.id,
        state: p.appointmentId
          ? "Parked, booking exists"
          : "Parked, no booking",
        ageMs: now.getTime() - parkedCaptureSince(p).getTime(),
        attempts: null,
        lastError: lastError(p.description),
        links: [
          { label: "Payment", path: `payments/${encodeURIComponent(p.id)}` },
          tracePayment(p.id),
        ],
      }),
    }),
  },
  {
    key: "uncreditedTopUps",
    label: "Wallet money that didn’t arrive",
    todo: "Refund at Razorpay any that doesn’t match its order. We keep trying the rest for 30 days.",
    runbook: "2-a-wallet-top-up-was-paid-but-not-credited",
    ...tableQueue({
      where: (now) => uncreditedTopUpWhere(now),
      count: (where) => prisma.walletTopUp.count({ where }),
      find: (where, skip, take) =>
        prisma.walletTopUp.findMany({
          where,
          orderBy: [{ capturedAt: "asc" }, { id: "asc" }],
          skip,
          take,
          select: {
            id: true,
            clientIdempotencyKey: true,
            gatewayOrderId: true,
            gatewayPaymentId: true,
            amountPaise: true,
            status: true,
            capturedAt: true,
            createdAt: true,
            billingAccount: {
              select: {
                ownerOrgId: true,
                organization: { select: { name: true } },
              },
            },
          },
        }),
      item: (t, now) => {
        const since = t.capturedAt ?? t.createdAt;
        const org =
          t.billingAccount.organization?.name ?? t.billingAccount.ownerOrgId;
        return {
          id: t.gatewayPaymentId ?? t.id,
          state: `${org}: ${formatCurrencyAmount(t.amountPaise, "INR")} authorised, ${words(t.status)}`,
          ageMs: now.getTime() - since.getTime(),
          attempts: null,
          lastError: `Top-up ${t.clientIdempotencyKey}, order ${t.gatewayOrderId ?? "none"}`,
          links: [
            {
              label: "Organisation",
              path: `organizations/${encodeURIComponent(t.billingAccount.ownerOrgId)}`,
            },
          ],
        };
      },
    }),
  },
  {
    key: "unappliedCaptures",
    label: "Payments with no booking",
    todo: "Send each one back to the card or UPI it came from.",
    ...tableQueue({
      where: (): Prisma.ParkedCaptureWhereInput => ({
        status: { in: ["OPEN", "REFUND_PENDING"] },
      }),
      count: (where) => prisma.parkedCapture.count({ where }),
      find: (where, skip, take) =>
        prisma.parkedCapture.findMany({
          where,
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
          skip,
          take,
          select: {
            gatewayPaymentId: true,
            gatewayOrderId: true,
            paymentId: true,
            reason: true,
            currency: true,
            amountMinor: true,
            refundedMinor: true,
            takenBackMinor: true,
            status: true,
            claimAmountMinor: true,
            claimedAt: true,
            createdAt: true,
            refunds: {
              where: { status: "PENDING" },
              select: { amountMinor: true },
            },
          },
        }),
      item: (c, now) => {
        const { state, action } = parkedCaptureAction(c, now);
        return {
          id: c.gatewayPaymentId,
          state,
          ageMs: now.getTime() - c.createdAt.getTime(),
          attempts: null,
          lastError: parkedCaptureLine(c),
          // The trace opens by the gateway payment id, which every parked capture has.
          links: [
            ...(c.paymentId
              ? [
                  {
                    label: "Payment",
                    path: `payments/${encodeURIComponent(c.paymentId)}`,
                  },
                ]
              : []),
            tracePayment(c.gatewayPaymentId),
          ],
          action,
        };
      },
    }),
  },
  {
    key: "stuckAutoRefunds",
    label: "Refunds that didn’t go by themselves",
    todo: "Refund each payment yourself from Refunds.",
    runbook: "3-a-refund-is-not-landing",
    ...tableQueue({
      where: () => STUCK_AUTO_REFUND_WHERE,
      count: (where) => prisma.payment.count({ where }),
      find: (where, skip, take) =>
        prisma.payment.findMany({
          where,
          orderBy: parkedCaptureOrder("asc"),
          skip,
          take,
          select: {
            id: true,
            description: true,
            capturedAt: true,
            createdAt: true,
            _count: { select: { refunds: true } },
          },
          relationLoadStrategy: "join",
        }),
      item: (p, now) => ({
        id: p.id,
        state: "Refund by hand",
        ageMs: now.getTime() - parkedCaptureSince(p).getTime(),
        attempts: p._count.refunds,
        lastError: lastError(p.description),
        links: [
          { label: "Payment", path: `payments/${encodeURIComponent(p.id)}` },
          tracePayment(p.id),
          { label: "Refunds", path: "money/refunds" },
        ],
      }),
    }),
  },
  {
    key: "partlyReturned",
    label: "Only part of the money went back",
    todo: "Open the payment. Refund the rest, or check that we should keep it.",
    runbook: "1-a-buyer-paid-but-has-no-booking",
    counts: () => [
      prisma.$queryRaw(
        Prisma.sql`SELECT count(*)::int AS total FROM (${PARTLY_RETURNED}) q`,
      ),
    ],
    rows: async (now, _limitMs, skip, take) =>
      (await readPartlyReturned(skip, take)).map(
        ({ payment: p, refundedAt, returnedPaise, onItsWay }) => ({
          id: p.id,
          state: `${formatCurrencyAmount(returnedPaise, "INR")} of ${formatCurrencyAmount(p.amountPaise, "INR")} ${onItsWay ? "went back or is on its way" : "went back"}, ${
            p.appointmentId ? "booking exists" : "no booking"
          }`,
          ageMs: now.getTime() - refundedAt.getTime(),
          attempts: null,
          lastError: lastError(p.description),
          links: [
            { label: "Payment", path: `payments/${encodeURIComponent(p.id)}` },
            tracePayment(p.id),
          ],
        }),
      ),
  },
  {
    key: "slowRefunds",
    label: "Refunds Razorpay hasn’t finished",
    todo: "Open a ticket with Razorpay. Don’t pay by bank meanwhile.",
    runbook: "3-a-refund-is-not-landing",
    ...tableQueue({
      where: (now) => slowRefundWhere(now),
      count: (where) => prisma.refund.count({ where }),
      find: (where, skip, take) =>
        prisma.refund.findMany({
          where,
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
          skip,
          take,
          select: {
            refundId: true,
            paymentId: true,
            createdAt: true,
            metadata: true,
            payment: {
              select: { gatewayPaymentId: true, paymentIntent: true },
            },
          },
        }),
      item: (r, now) => ({
        id: r.refundId,
        state: `The refund ${slowRefundReason(r)}`,
        ageMs: now.getTime() - r.createdAt.getTime(),
        attempts: null,
        lastError: refundTicketDetails(r),
        links: [
          {
            label: "Payment",
            path: `payments/${encodeURIComponent(r.paymentId)}`,
          },
          tracePayment(r.paymentId),
          { label: "Refunds", path: "money/refunds" },
        ],
      }),
    }),
  },
  {
    key: "refundedLiveBookings",
    label: "Refunded, but the booking is still on",
    todo: "End the booking if it shouldn’t go ahead. No more money is due.",
    counts: () => [
      prisma.$queryRaw(
        Prisma.sql`SELECT count(*)::int AS total FROM (${REFUNDED_LIVE_BOOKINGS}) q`,
      ),
    ],
    rows: async (now, _limitMs, skip, take) =>
      (await readRefundedLiveBookings(skip, take)).map(
        ({ payment: p, refundedAt, outsidePaise }) => ({
          id: p.id,
          state: refundedLiveSentence(p, outsidePaise),
          ageMs: now.getTime() - refundedAt.getTime(),
          attempts: null,
          lastError: null,
          links: [
            ...(p.appointmentId
              ? [
                  {
                    label: "Booking",
                    path: `appointments/${encodeURIComponent(p.appointmentId)}`,
                  },
                ]
              : []),
            { label: "Payment", path: `payments/${encodeURIComponent(p.id)}` },
            tracePayment(p.id),
          ],
        }),
      ),
  },
  {
    key: "payoutsStuck",
    label: "Payouts that haven’t arrived",
    todo: "Open each one and read why.",
    runbook: "4-a-payout-was-not-paid",
    counts: (now, limitMs) => {
      const where = stuckPayoutWhere(now, limitMs);
      return [
        prisma.expertPayout.count({ where }),
        prisma.organizationPayout.count({ where }),
      ];
    },
    // Two tables share one order, so each gives its first `skip + take` rows and the merge is cut to the page.
    rows: async (now, limitMs, skip, take) => {
      const where = stuckPayoutWhere(now, limitMs);
      const expert = await prisma.expertPayout.findMany({
        where,
        orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
        take: skip + take,
        select: {
          id: true,
          status: true,
          updatedAt: true,
          retryCount: true,
          failureReason: true,
          needsReconciliationAt: true,
        },
      });
      const org = await prisma.organizationPayout.findMany({
        where,
        orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
        take: skip + take,
        select: {
          id: true,
          status: true,
          updatedAt: true,
          failureReason: true,
          needsReconciliationAt: true,
        },
      });
      const merged: KeyedItem[] = [
        ...expert.map((p) => ({
          key: p.updatedAt.getTime(),
          item: {
            id: p.id,
            state: `Expert payout, ${payoutStuckState(p)}`,
            ageMs: now.getTime() - p.updatedAt.getTime(),
            attempts: p.retryCount,
            lastError: lastError(p.failureReason),
            links: [
              {
                label: "Payout",
                path: `payouts/${encodeURIComponent(p.id)}`,
              },
            ],
          },
        })),
        ...org.map((p) => ({
          key: p.updatedAt.getTime(),
          item: {
            id: p.id,
            state: `Organisation payout, ${payoutStuckState(p)}`,
            ageMs: now.getTime() - p.updatedAt.getTime(),
            attempts: null,
            lastError: lastError(p.failureReason),
            links: [
              {
                label: "Organisation payouts",
                path: "money/payouts?tab=organisations",
              },
            ],
          },
        })),
      ];
      return merged
        .toSorted(byKeyThenId)
        .slice(skip, skip + take)
        .map((r) => r.item);
    },
  },
  {
    key: "dunningNotices",
    label: "Late-invoice notices that didn’t go",
    todo: "Run the Dunning job from All jobs.",
    runbook: "7-an-invoice-is-overdue-escalating-wrongly-or-not-generated",
    ...tableQueue({
      where: (now, limitMs): Prisma.OrganizationInvoiceWhereInput => {
        const reminderDue = before(now, REMINDER_INTERVAL_MS + limitMs);
        return {
          organization: { status: { in: [...DUNNABLE_ORG_STATUSES] } },
          OR: [
            {
              status: "ISSUED",
              markedOverdueAt: null,
              dueDate: { lte: before(now, limitMs) },
            },
            {
              status: "OVERDUE",
              dunningReminderCount: { lt: MAX_REMINDERS },
              OR: [
                { lastDunningReminderAt: { lte: reminderDue } },
                {
                  lastDunningReminderAt: null,
                  markedOverdueAt: { lte: reminderDue },
                },
              ],
            },
          ],
        };
      },
      count: (where) => prisma.organizationInvoice.count({ where }),
      find: (where, skip, take) =>
        prisma.organizationInvoice.findMany({
          where,
          orderBy: [{ dueDate: "asc" }, { id: "asc" }],
          skip,
          take,
          select: {
            id: true,
            invoiceNumber: true,
            status: true,
            dueDate: true,
            markedOverdueAt: true,
            lastDunningReminderAt: true,
            dunningReminderCount: true,
          },
        }),
      item: (i, now) => {
        const anchor = i.lastDunningReminderAt ?? i.markedOverdueAt;
        const duePoint =
          i.status === "ISSUED" || !anchor
            ? i.dueDate.getTime()
            : anchor.getTime() + REMINDER_INTERVAL_MS;
        return {
          id: i.id,
          state:
            i.status === "ISSUED"
              ? `${i.invoiceNumber}: overdue notice not sent`
              : `${i.invoiceNumber}: reminder ${i.dunningReminderCount + 1} not sent`,
          ageMs: now.getTime() - duePoint,
          attempts: i.dunningReminderCount,
          lastError: null,
          links: [
            { label: "Invoices", path: "invoices" },
            { label: "All jobs", path: "system-jobs?tab=jobs" },
          ],
        };
      },
    }),
  },
  {
    key: "disputesDue",
    label: "Disputes that need our evidence",
    todo: "Answer each one before its deadline.",
    deadline: true,
    ...tableQueue({
      where: (now): Prisma.DisputeWhereInput => ({
        status: { in: RESPONSE_DUE_DISPUTE_STATUSES },
        dueAt: { lte: new Date(now.getTime() + DISPUTE_RESPONSE_LEAD_MS) },
      }),
      count: (where) => prisma.dispute.count({ where }),
      find: (where, skip, take) =>
        prisma.dispute.findMany({
          where,
          orderBy: [{ dueAt: "asc" }, { id: "asc" }],
          skip,
          take,
          select: { id: true, paymentId: true, status: true, dueAt: true },
        }),
      // Measured from the deadline itself; only the listing opens 48 h early.
      item: (d, now) => ({
        id: d.id,
        state: `Dispute, ${words(d.status)}`,
        ageMs: now.getTime() - (d.dueAt ?? now).getTime(),
        attempts: null,
        lastError: null,
        links: [
          { label: "Dispute", path: `disputes/${encodeURIComponent(d.id)}` },
          ...(d.paymentId ? [tracePayment(d.paymentId)] : []),
        ],
      }),
    }),
  },
  {
    key: "webhookEvents",
    label: "Messages from Razorpay we couldn’t use",
    todo: "Try again the ones that gave up. We keep trying the rest by ourselves.",
    ...tableQueue({
      where: (now, limitMs): Prisma.WebhookEventWhereInput => ({
        isProcessed: false,
        receivedAt: { lte: before(now, limitMs) },
      }),
      count: (where) => prisma.webhookEvent.count({ where }),
      find: (where, skip, take) =>
        prisma.webhookEvent.findMany({
          where,
          orderBy: [{ receivedAt: "asc" }, { id: "asc" }],
          skip,
          take,
          select: {
            id: true,
            eventType: true,
            receivedAt: true,
            deferCount: true,
            error: true,
          },
        }),
      item: (w, now) => ({
        id: w.id,
        state: `${w.eventType} event`,
        ageMs: now.getTime() - w.receivedAt.getTime(),
        attempts: w.deferCount,
        lastError: lastError(w.error),
        links: [{ label: "All jobs", path: "system-jobs?tab=jobs" }],
        // The requeue route takes only an event the retries no longer own.
        action: isTerminalWebhookError(w.error)
          ? { kind: "webhookRequeue", webhookEventId: w.id }
          : undefined,
      }),
    }),
  },
  {
    key: "emailRetries",
    label: "Emails that didn’t go",
    todo: "Send again the ones that gave up. We keep trying the rest by ourselves.",
    ...tableQueue({
      where: (now, limitMs): Prisma.EmailOutboxWhereInput => ({
        OR: [...retryDue(before(now, limitMs)), DEAD_LETTER_EMAIL_WHERE],
      }),
      count: (where) => prisma.emailOutbox.count({ where }),
      find: (where, skip, take) =>
        prisma.emailOutbox.findMany({
          where,
          orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
          skip,
          take,
          select: {
            id: true,
            recipient: true,
            emailType: true,
            status: true,
            attempts: true,
            lastError: true,
            nextRetryAt: true,
            resendId: true,
            sentAt: true,
            firstAttemptAt: true,
            createdAt: true,
            updatedAt: true,
          },
        }),
      item: (e, now) => {
        const refusal = emailReplayRefusal(e, now);
        const gaveUp = e.status === "DEAD_LETTER";
        return {
          id: e.id,
          state: sentence(
            `${words(e.emailType)} email to ${e.recipient}, ${retryState(e.status)}`,
          ),
          ageMs:
            now.getTime() -
            (gaveUp ? e.updatedAt : (e.nextRetryAt ?? e.createdAt)).getTime(),
          attempts: e.attempts,
          lastError: lastError(e.lastError),
          links: [{ label: "All jobs", path: "system-jobs?tab=jobs" }],
          // The replay route refuses the rest; a message that gave up says why.
          ...(gaveUp && refusal
            ? { note: EMAIL_REPLAY_EXPLANATIONS[refusal] }
            : {}),
          action:
            refusal === null
              ? { kind: "emailRetry", emailId: e.id }
              : undefined,
        };
      },
    }),
  },
  {
    key: "notificationRetries",
    label: "In-app notices that didn’t go",
    todo: "Run “Send in-app notifications” from All jobs to try the late ones again.",
    ...tableQueue({
      where: (now, limitMs): Prisma.NotificationOutboxWhereInput => ({
        OR: [...retryDue(before(now, limitMs)), DEAD_LETTER_BELL_WHERE],
      }),
      count: (where) => prisma.notificationOutbox.count({ where }),
      find: (where, skip, take) =>
        prisma.notificationOutbox.findMany({
          where,
          orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
          skip,
          take,
          select: {
            id: true,
            workflowId: true,
            status: true,
            attempts: true,
            lastError: true,
            nextRetryAt: true,
            createdAt: true,
            updatedAt: true,
          },
        }),
      item: (n, now) => ({
        id: n.id,
        state: sentence(
          `${n.workflowId.replace(/[-_]+/g, " ")} notification, ${retryState(n.status)}`,
        ),
        ageMs:
          now.getTime() -
          (n.status === "DEAD_LETTER"
            ? n.updatedAt
            : (n.nextRetryAt ?? n.createdAt)
          ).getTime(),
        attempts: n.attempts,
        lastError: lastError(n.lastError),
        links: [{ label: "All jobs", path: "system-jobs?tab=jobs" }],
      }),
    }),
  },
];

const queueSizeSchema = z.union([
  z.number(),
  countRowSchema.transform(([row]) => row.total),
]);

/** A queue's size: the sum of its count statements' answers. */
const sizeOf = (values: unknown[]): number =>
  values.reduce<number>((sum, v) => sum + queueSizeSchema.parse(v), 0);

/**
 * One page of a queue. A first page that fits is its own total, in one
 * statement per table; any other page also runs the queue's counts. A page
 * past the end of a queue that has shrunk reads as its last page.
 */
async function readPage(
  source: AttentionSource,
  now: Date,
  page: number,
): Promise<AttentionPage> {
  const limitMs = LIMITS_MS[source.key];
  const skip = (page - 1) * BACKLOG_PAGE_SIZE;
  const rows = await source.rows(now, limitMs, skip, BACKLOG_PAGE_SIZE + 1);
  if (page === 1 && rows.length <= BACKLOG_PAGE_SIZE) {
    return { rows, total: rows.length, page };
  }
  const counted: unknown[] = [];
  for (const count of source.counts(now, limitMs)) counted.push(await count);
  const total = sizeOf(counted);
  if (rows.length === 0) {
    const lastPage = Math.max(1, Math.ceil(total / BACKLOG_PAGE_SIZE));
    return readPage(source, now, Math.min(page - 1, lastPage));
  }
  const shown = rows.slice(0, BACKLOG_PAGE_SIZE);
  // The count is not a snapshot of the page read, so it never says fewer than the page shows.
  return { rows: shown, total: Math.max(total, skip + shown.length), page };
}

const QUEUE_KEYS: ReadonlySet<string> = new Set(SOURCES.map((s) => s.key));

/** Whether a `?queue=` value names a watched queue. */
export function isAttentionQueueKey(value: string): value is AttentionQueueKey {
  return QUEUE_KEYS.has(value);
}

/**
 * Every watched queue's stuck items, oldest first, read-only and in sequence
 * for `PG_POOL_MAX=1`. `pages` names the page of any queue not on its first.
 */
export async function readNeedsAttention(
  now = new Date(),
  pages: Partial<Record<AttentionQueueKey, number>> = {},
): Promise<AttentionQueue[]> {
  const queues: AttentionQueue[] = [];
  for (const source of SOURCES) {
    let items: AttentionPage | null;
    try {
      items = await readPage(source, now, pages[source.key] ?? 1);
    } catch (err) {
      console.warn(
        `[needs-attention] ${source.key} read failed:`,
        err instanceof Error ? err.message : String(err),
      );
      items = null;
    }
    queues.push({
      key: source.key,
      label: source.label,
      todo: source.todo,
      runbookUrl: source.runbook ? `${RUNBOOKS_URL}#${source.runbook}` : null,
      deadline: source.deadline ?? false,
      items,
    });
  }
  return queues;
}

/**
 * The size of the whole backlog as statements a caller batches, with the fold
 * of their answers: the same `where` per queue as the pages above.
 */
export function backlogCountReads(now = new Date()): {
  reads: PrismaPromise<unknown>[];
  total: (values: unknown[]) => number;
} {
  return {
    reads: SOURCES.flatMap((source) =>
      source.counts(now, LIMITS_MS[source.key]),
    ),
    total: sizeOf,
  };
}
