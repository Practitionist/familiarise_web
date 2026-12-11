/**
 * Payment Status Reconciliation - Core Logic
 *
 * Reconciles payment status with Razorpay.
 * Finds PENDING payments and queries gateways for actual status, and re-reads
 * orders we closed in the last 72 hours so a capture there is refunded.
 *
 * This catches cases where:
 * - Payment webhook was missed or delayed
 * - DB update failed after gateway processed payment
 * - Network timeout during payment confirmation
 *
 * Registered in lib/cron/cleanup-registry.ts and run by the ticker every 15 minutes.
 */

import { PRE_MINT_INTENT_PREFIX } from "@/lib/payments/pre-mint-intent";
import {
  startDeadline,
  SWEEP_START_DEADLINE_MS,
  untilAborted,
} from "@/lib/cron/run-deadline";
import {
  compareLeastRecentlyReconciled,
  LEAST_RECENTLY_RECONCILED,
} from "@/lib/payments/payouts/reconcile-cursor";
import prisma, { type PrismaLike } from "../../lib/prisma";
import { PaymentStatus, PaymentGateway, Prisma } from "@prisma/client";
import * as Sentry from "@sentry/nextjs";
import { withCronLock, LONG_JOB_TTL_MS } from "@/lib/cron/with-cron-lock";
import { routeCapturedPayment } from "@/app/api/webhooks/razorpay-dispatch";
import { isCaptureDeferred } from "@/lib/payments/webhooks/capture-time";
import { isParkedOutcome } from "@/lib/payments/webhooks/unapplied-capture";
import { retireOrphanPendingPayment } from "./cleanup-abandoned-payments";
import { reverseCreditsForPayment } from "@/lib/referrals/service";
import { returnDiscountUse } from "@/lib/payments/checkout/discount-use";
import { reverseBookingUtilization } from "@/lib/api/organizations/program-helpers";
import { recordSystemEvent } from "@/lib/enterprise/system-events";
import { reportSentryMessage } from "@/lib/observability/report";
import {
  hasDueRowFailureReport,
  reportNewRowFailures,
  type RowFailure,
} from "@/lib/observability/row-failures";
import { reportStandingFinding } from "@/lib/observability/standing-finding";
import {
  gatewayCurrencySchema,
  gatewayPaymentTime,
  razorpayNotesSchema,
} from "@/schemas/webhooks/razorpay";
import { isUnknownIdAnswer } from "@/lib/payments/core/razorpay-unknown-id";
import {
  razorpayErrorDescription,
  razorpayGet,
  recordGatewayRefunds,
} from "@/lib/payments/webhooks/gateway-refund-import";
import { z } from "zod";

// Only reconcile payments older than 5 minutes (give webhooks time)
const MIN_AGE_MINUTES = 5;

// Don't reconcile payments older than 7 days
const MAX_AGE_DAYS = 7;

// A gateway read is not started with less budget than this left; the row stays unstamped and first.
const GATEWAY_READ_HEADROOM_MS = 3_000;

// #1757 — a PENDING row this old whose id the gateway does not know is retired,
// not re-reported every tick; younger ones may still be gateway lag.
const DEFAULT_ORPHAN_PENDING_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

// A row marked for manual recovery is excluded from every orphan sweep.
const MANUAL_RECOVERY_PREFIX = "REQUIRES_MANUAL_RECOVERY:";
const notManualRecoveryWhere = {
  OR: [
    { description: null },
    { NOT: { description: { startsWith: MANUAL_RECOVERY_PREFIX } } },
  ],
} satisfies Prisma.PaymentWhereInput;

const RAZORPAY_ORDER_PREFIX = "order_";

// Pre-mint rows belong to the approval pay-link sweep until their hold lapses,
// and blank intents have nothing to look up.
const reconcilableIntentWhere = {
  NOT: [
    { paymentIntent: "" },
    { paymentIntent: { startsWith: PRE_MINT_INTENT_PREFIX } },
  ],
} satisfies Prisma.PaymentWhereInput;

/** The stale-window cohort; shared with the ticker's idle probe. */
function stalePendingPaymentWhere(
  minAge: Date,
  maxAge: Date,
): Prisma.PaymentWhereInput {
  return {
    paymentStatus: PaymentStatus.PENDING,
    paymentGateway: PaymentGateway.RAZORPAY,
    createdAt: {
      lt: minAge,
      gte: maxAge,
    },
    AND: [reconcilableIntentWhere, notManualRecoveryWhere],
  };
}

// Razorpay late authorisation polls the bank for up to 3 days, so an order we closed is re-read that long.
const CLOSED_ORDER_REREAD_MS = 72 * 60 * 60 * 1000;
// An order past its 72 hours still gets one read after them, if it comes within this grace.
const CLOSED_ORDER_FINAL_READ_GRACE_MS = 24 * 60 * 60 * 1000;

/**
 * Real gateway orders we closed (EXPIRED) with no capture recorded: closed in the last 72 hours, or past
 * them but not read since. `updatedAt` is never earlier than the close: every EXPIRED writer is a Prisma
 * write, and the poll stamp is raw SQL.
 */
function closedOrderSql(now: Date): Prisma.Sql {
  const horizon = new Date(now.getTime() - CLOSED_ORDER_REREAD_MS);
  const floor = new Date(horizon.getTime() - CLOSED_ORDER_FINAL_READ_GRACE_MS);
  return Prisma.sql`"paymentStatus" = 'EXPIRED'
    AND "paymentGateway" = 'RAZORPAY'
    AND starts_with("paymentIntent", ${RAZORPAY_ORDER_PREFIX})
    AND "capturedAt" IS NULL
    AND ("description" IS NULL OR NOT starts_with("description", ${MANUAL_RECOVERY_PREFIX}))
    AND "updatedAt" >= ${floor}
    AND (
      "updatedAt" >= ${horizon}
      OR "lastReconciledAt" IS NULL
      OR "lastReconciledAt" < "updatedAt" + make_interval(secs => ${CLOSED_ORDER_REREAD_MS / 1000})
    )`;
}

/** A superset of {@link closedOrderSql} for the idle probe. */
function closedOrderProbeWhere(now: Date): Prisma.PaymentWhereInput {
  return {
    paymentStatus: PaymentStatus.EXPIRED,
    paymentGateway: PaymentGateway.RAZORPAY,
    paymentIntent: { startsWith: RAZORPAY_ORDER_PREFIX },
    capturedAt: null,
    updatedAt: {
      gte: new Date(
        now.getTime() -
          CLOSED_ORDER_REREAD_MS -
          CLOSED_ORDER_FINAL_READ_GRACE_MS,
      ),
    },
    AND: [reconcilableIntentWhere, notManualRecoveryWhere],
  };
}

/**
 * Closed orders, first-come first-served: an order not read since its close queues at its close time,
 * one already read at its last read, so new closes never displace a repeat read.
 */
async function readClosedOrderCohort(now: Date, limit: number) {
  const ids = await prisma.$queryRaw<{ id: string }[]>`
    SELECT id FROM "Payment"
    WHERE ${closedOrderSql(now)}
    ORDER BY GREATEST("lastReconciledAt", "updatedAt") ASC, id ASC
    LIMIT ${limit}`;
  if (ids.length === 0) return [];
  const rows = await prisma.payment.findMany({
    // The probe's superset, so the idle probe and this claim read one predicate.
    where: {
      AND: [{ id: { in: ids.map((r) => r.id) } }, closedOrderProbeWhere(now)],
    },
    include: {
      user: { select: { email: true, name: true } },
      appointment: { select: { id: true, appointmentType: true } },
    },
  });
  const byId = new Map(rows.map((r) => [r.id, r]));
  return ids.flatMap((r) => byId.get(r.id) ?? []);
}

/**
 * Alternates the lists so each gets its share of `limit`, a list with fewer rows giving its share to the other.
 * Every list with rows gets at least one, so a limit below the list count still reaches each.
 */
function interleave<T>(lists: T[][], limit: number): T[] {
  const cap = Math.max(limit, lists.filter((l) => l.length > 0).length);
  const out: T[] = [];
  for (let i = 0; out.length < cap; i++) {
    const round = lists.map((l) => l[i]).filter((x) => x !== undefined);
    if (round.length === 0) break;
    out.push(...round);
  }
  return out.slice(0, cap);
}

/** PENDING rows past the orphan age; shared with the ticker's idle probe. */
function orphanPendingCandidateWhere(
  orphanCutoff: Date,
): Prisma.PaymentWhereInput {
  return {
    paymentStatus: PaymentStatus.PENDING,
    createdAt: { lt: orphanCutoff },
    AND: [reconcilableIntentWhere, notManualRecoveryWhere],
  };
}

/** True when a cohort the run reads holds a payment, or a row-failure page Sentry has not accepted is due. */
export async function hasPaymentStatusReconcileWork(
  db: PrismaLike,
  now: Date,
  outOfTime: () => boolean,
): Promise<boolean> {
  const t = now.getTime();
  if (outOfTime()) return true;
  const row = await db.payment.findFirst({
    where: {
      OR: [
        stalePendingPaymentWhere(
          new Date(t - MIN_AGE_MINUTES * 60 * 1000),
          new Date(t - MAX_AGE_DAYS * 24 * 60 * 60 * 1000),
        ),
        orphanPendingCandidateWhere(
          new Date(t - DEFAULT_ORPHAN_PENDING_MAX_AGE_MS),
        ),
        closedOrderProbeWhere(now),
      ],
    },
    select: { id: true },
  });
  if (row !== null || outOfTime()) return true;
  return hasDueRowFailureReport(db, "reconcile-payment-status", now);
}

export interface PaymentReconciliationResult {
  success: boolean;
  totalProcessed: number;
  reconciledCount: number;
  succeededCount: number;
  failedCount: number;
  expiredCount: number;
  skippedCount: number;
  /** #1708 — PENDING rows whose gateway id the gateway does not know. */
  unresolvableCount: number;
  unresolvable: string[];
  /** #1757 — unknown-id rows past the orphan age, retired PENDING → EXPIRED. */
  retiredCount: number;
  retired: string[];
  /** Closed orders read again at the gateway this run. */
  closedOrdersRead: number;
  /** Closed orders found captured and sent to the late-capture refund. */
  lateCaptures: string[];
  /** PENDING rows past the reconcile window found captured, routed through late-capture handling and paged. */
  capturedOutsideWindow: string[];
  /** Captured PENDING side payments or non-booking orders Razorpay already refunded in part: left unconfirmed and paged. */
  heldForRefund: string[];
  /** Captures refunded at Razorpay before any door confirmed them, now recorded as refunded; alerted once per run. */
  handRefunded: string[];
  /** Rows paged this run for a failure not paged before. */
  newFailures: number;
  /** Rows failing as they failed before; counted, not paged. */
  repeatFailures: number;
  /** New row failures the error budget held; a later run pages them. */
  heldFailures: number;
  errors: string[];
  timestamp: string;
}

// #1708 — `unknown_id` (the gateway has no record of the id; terminal per row)
// is kept apart from `gateway_error` (unreachable, down or bad auth; retried).
type GatewayLookup =
  | {
      kind: "status";
      status: string;
      failureMessage?: string;
      paymentId?: string;
      /** The order's notes (the payment's when the order has none); the rail is decided from the app's rows. */
      notes?: Record<string, string>;
      /** Captured amount in paise, for the parity check. */
      amountPaise?: number;
      /** Already refunded at the gateway, for example from the Razorpay dashboard. */
      refundedPaise?: number;
      /** The captured payment's currency; the booking writer parks anything but INR. */
      currency?: string;
      /** Razorpay's `method` for the captured payment; recorded as the instrument. */
      method?: string;
      /** When the captured payment started; the gateway's payment record has no capture time. */
      paymentStartedAt?: Date;
    }
  | { kind: "unknown_id"; detail: string }
  | { kind: "gateway_error"; detail: string };

export interface ReconcilePaymentStatusOptions {
  /** Maximum candidates examined per run, but at least one from each cohort with work; defaults to 50. */
  limit?: number;
  startedAt?: number;
}

/**
 * Query Razorpay for order/payment status
 */
async function getRazorpayPaymentStatus(
  orderId: string,
  deadlineAt: number,
): Promise<GatewayLookup> {
  const keyId = process.env.RAZORPAY_KEY_ID;
  const keySecret = process.env.RAZORPAY_SECRET;

  if (!keyId || !keySecret) {
    console.warn("Razorpay credentials not configured");
    return {
      kind: "gateway_error",
      detail: "Razorpay credentials not configured",
    };
  }

  try {
    // First get the order
    const orderResponse = await fetch(
      `https://api.razorpay.com/v1/orders/${orderId}`,
      {
        method: "GET",
        headers: {
          Authorization: `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString("base64")}`,
        },
        signal: AbortSignal.timeout(Math.max(1, deadlineAt - Date.now())),
      },
    );

    if (!orderResponse.ok) {
      // Razorpay answers 400 BAD_REQUEST_ERROR naming the id, not 404, for an
      // order it has no record of. Any other 400 refuses the request and says
      // nothing about the order; 401/403 is our key, the rest is their side.
      const { status } = orderResponse;
      const description = await razorpayErrorDescription(orderResponse);
      if (isUnknownIdAnswer(status, description)) {
        return { kind: "unknown_id", detail: `${status} ${description}` };
      }
      console.error(`Razorpay order API error: ${status} ${description}`);
      return { kind: "gateway_error", detail: `${status} ${description}` };
    }

    const order = await orderResponse.json();

    // If order is paid, get the payment details
    if (order.status === "paid") {
      const paymentsResponse = await fetch(
        `https://api.razorpay.com/v1/orders/${orderId}/payments`,
        {
          method: "GET",
          headers: {
            Authorization: `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString("base64")}`,
          },
          signal: AbortSignal.timeout(Math.max(1, deadlineAt - Date.now())),
        },
      );

      if (paymentsResponse.ok) {
        const payments = await paymentsResponse.json();
        const capturedPayment = payments.items?.find(
          (p: { status: string; captured?: unknown }) =>
            wasCaptured(p.status, p.captured),
        );
        // An authorisation Razorpay refunded uncaptured moved no money: the row is left alone.
        if (
          !capturedPayment &&
          payments.items?.some(
            (p: { status: string }) => p.status === "refunded",
          )
        ) {
          return { kind: "status", status: "refunded" };
        }
        if (capturedPayment) {
          // The app writes its notes on the order; a payment may carry none.
          const orderNotes = razorpayNotesSchema.parse(order.notes);
          return {
            kind: "status",
            status: capturedPayment.status,
            paymentId: capturedPayment.id,
            notes:
              Object.keys(orderNotes).length > 0
                ? orderNotes
                : razorpayNotesSchema.parse(capturedPayment.notes),
            amountPaise: Number(capturedPayment.amount),
            refundedPaise:
              z
                .number()
                .int()
                .nonnegative()
                .optional()
                .parse(capturedPayment.amount_refunded) ??
              (capturedPayment.status === "refunded"
                ? Number(capturedPayment.amount)
                : undefined),
            currency: gatewayCurrencySchema
              .optional()
              .parse(capturedPayment.currency),
            method: z
              .string()
              .optional()
              .catch(undefined)
              .parse(capturedPayment.method),
            paymentStartedAt: gatewayPaymentTime(
              z
                .number()
                .optional()
                .catch(undefined)
                .parse(capturedPayment.created_at),
            ),
          };
        }
      }
    }

    return { kind: "status", status: order.status };
  } catch (error) {
    console.error(`Failed to get Razorpay payment status: ${error}`);
    return {
      kind: "gateway_error",
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

/** A payment Razorpay captured, refunds since included; a refunded authorisation was never captured. */
function wasCaptured(status: string, captured: unknown): boolean {
  return status === "captured" || (status === "refunded" && captured === true);
}

const orderPaymentsSchema = z.object({
  items: z.array(
    z
      .object({
        id: z.string(),
        status: z.string(),
        captured: z.boolean().optional().catch(undefined),
        amount: z.number().int().positive(),
        // Absent on one listed attempt never fails the read; the capture handler counts none as INR.
        currency: gatewayCurrencySchema.optional(),
        amount_refunded: z.number().int().nonnegative().optional(),
        notes: razorpayNotesSchema,
      })
      .passthrough(),
  ),
});

/** What a closed order holds at the gateway; an authorisation alone is left to Razorpay's own auto-refund. */
type ClosedOrderLookup =
  | {
      kind: "captured";
      paymentId: string;
      notes: Record<string, string>;
      amountPaise: number;
      currency: string | undefined;
      /** Refunded at the gateway already, for example from the Razorpay dashboard. */
      refundedPaise: number;
    }
  | { kind: "authorized" }
  | { kind: "nothing" }
  | { kind: "gateway_error"; detail: string };

/** GET /v1/orders/:id/payments for an order we closed; an id Razorpay does not know holds nothing. */
async function readClosedOrder(
  orderId: string,
  deadlineAt: number,
): Promise<ClosedOrderLookup> {
  try {
    const body = await razorpayGet(
      `orders/${encodeURIComponent(orderId)}/payments`,
      deadlineAt,
    );
    if (body === null) return { kind: "nothing" };
    const { items } = orderPaymentsSchema.parse(body);
    const captured = items.find((p) => wasCaptured(p.status, p.captured));
    if (captured) {
      return {
        kind: "captured",
        paymentId: captured.id,
        notes: captured.notes,
        amountPaise: captured.amount,
        currency: captured.currency,
        refundedPaise:
          captured.amount_refunded ??
          (captured.status === "refunded" ? captured.amount : 0),
      };
    }
    return items.some((p) => p.status === "authorized")
      ? { kind: "authorized" }
      : { kind: "nothing" };
  } catch (error) {
    return {
      kind: "gateway_error",
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

// Notes naming a rail that settles rows other than a booking's Payment contradict a closed booking order: nothing is refunded on them here.
const NON_BOOKING_CAPTURE_TYPES: ReadonlySet<string> = new Set([
  "credit_purchase",
  "invoice_payment",
  "digital_product_purchase",
]);

/**
 * Records a closed booking order's capture and refunds what the gateway still holds. Refunds already made at
 * the gateway are recorded first by provider id, so only the rest is refunded. Returns false when another door
 * recorded the capture first; throws when a gateway refund could not be recorded or the refund failed.
 */
async function refundClosedOrderCapture(
  payment: { id: string; paymentIntent: string },
  held: Extract<ClosedOrderLookup, { kind: "captured" }>,
  deadlineAt: number,
): Promise<boolean> {
  // Dynamic, as Request again's re-check imports them: the capture handlers reach back into booking.
  const { handlePaymentSuccess, refundLateCapture, settleAutoRefundMarker } =
    await import("@/lib/payments/webhooks/handlers");
  const outcome = await handlePaymentSuccess(
    payment.paymentIntent,
    held.notes,
    held.amountPaise,
    held.paymentId,
    { deferLateCaptureRefund: true, currency: held.currency },
  );
  if (outcome !== "captured_after_release") return false;
  if (held.refundedPaise > 0) {
    const { pendingAtGateway } = await recordGatewayRefunds(
      payment.paymentIntent,
      held.paymentId,
      deadlineAt,
    );
    // A gateway refund still in flight may fail: the marker stays for retry-auto-refunds.
    if (pendingAtGateway) return true;
  }
  const owedPaise = held.amountPaise - held.refundedPaise;
  if (owedPaise > 0) {
    await refundLateCapture({
      paymentId: payment.id,
      amountPaise: owedPaise,
      releasedBy: `payment ${PaymentStatus.EXPIRED}`,
      gatewayPaymentId: held.paymentId,
      failureReportedByCaller: true,
    });
  } else {
    await settleAutoRefundMarker(payment.id);
  }
  return true;
}

/**
 * Map gateway payment status to our PaymentStatus
 */
function mapGatewayStatus(
  gateway: PaymentGateway,
  status: string,
): PaymentStatus | null {
  if (gateway === PaymentGateway.RAZORPAY) {
    switch (status) {
      case "paid":
      case "captured":
        return PaymentStatus.SUCCEEDED;
      case "created":
      case "attempted":
        return PaymentStatus.PENDING;
      case "expired":
        return PaymentStatus.EXPIRED;
      case "failed":
        return PaymentStatus.FAILED;
      default:
        return null;
    }
  }

  return null;
}

/**
 * Find and reconcile stale PENDING payments
 */
// #476 — locked at the core so every entry (GH Actions / HTTP) shares one
// mutual exclusion; fail-closed: money state must not double-run unlocked.
export async function reconcilePaymentStatus(
  opts: ReconcilePaymentStatusOptions = {},
): Promise<PaymentReconciliationResult> {
  return withCronLock(
    "reconcile-payment-status",
    { failMode: "closed", ttlMs: LONG_JOB_TTL_MS },
    ({ signal }) => reconcilePaymentStatusUnlocked(opts, signal),
  );
}

async function reconcilePaymentStatusUnlocked(
  opts: ReconcilePaymentStatusOptions,
  signal: AbortSignal,
): Promise<PaymentReconciliationResult> {
  const startedAt = opts.startedAt ?? Date.now();
  const pastDeadline = untilAborted(startDeadline(startedAt), signal);
  const limit = opts.limit ?? 50;
  const errors: string[] = [];
  let reconciledCount = 0;
  let succeededCount = 0;
  let failedCount = 0;
  let expiredCount = 0;
  let skippedCount = 0;
  let unresolvableCount = 0;
  const unresolvable: string[] = [];
  let retiredCount = 0;
  const retired: string[] = [];

  const minAge = new Date(Date.now() - MIN_AGE_MINUTES * 60 * 1000);
  const maxAge = new Date(Date.now() - MAX_AGE_DAYS * 24 * 60 * 60 * 1000);
  const orphanCutoff = new Date(Date.now() - DEFAULT_ORPHAN_PENDING_MAX_AGE_MS);

  // Find stale PENDING payments
  const stalePendingPayments = await prisma.payment.findMany({
    where: stalePendingPaymentWhere(minAge, maxAge),
    include: {
      user: { select: { email: true, name: true } },
      appointment: { select: { id: true, appointmentType: true } },
    },
    orderBy: [LEAST_RECENTLY_RECONCILED, { id: "asc" }],
    take: limit,
  });

  // #1757 — the terminal cohort: PENDING rows older than the orphan age, which
  // the window above never reaches. Only an unknown-id answer acts on them.
  const orphanCandidates = await prisma.payment.findMany({
    where: orphanPendingCandidateWhere(orphanCutoff),
    include: {
      user: { select: { email: true, name: true } },
      appointment: { select: { id: true, appointmentType: true } },
    },
    orderBy: [LEAST_RECENTLY_RECONCILED, { id: "asc" }],
    take: limit,
  });
  const orphanCandidateIds = new Set(orphanCandidates.map((p) => p.id));

  // Orders we closed: a capture there after a lost webhook is found here and refunded.
  const closedOrders = await readClosedOrderCohort(new Date(), limit);
  const closedOrderIds = new Set(closedOrders.map((p) => p.id));

  const pendingCohort = [
    ...stalePendingPayments,
    ...orphanCandidates.filter(
      (p) => !stalePendingPayments.some((s) => s.id === p.id),
    ),
  ].sort(compareLeastRecentlyReconciled);
  // Pending work and closed orders share the limit half and half, so neither starves the other.
  const cohort = interleave(
    [
      pendingCohort,
      closedOrders.filter((p) => !pendingCohort.some((q) => q.id === p.id)),
    ],
    limit,
  );
  let closedOrdersRead = 0;
  const lateCaptures: string[] = [];
  const capturedOutsideWindow: string[] = [];
  const heldForRefund: string[] = [];
  const handRefunded: string[] = [];
  const rowFailures: RowFailure[] = [];
  let totalProcessed = 0;
  // Razorpay rows left unread for want of keys; any of them fails the run.
  let credsSkipped = 0;

  const razorpayConfigured = !!(
    process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_SECRET
  );
  if (!razorpayConfigured) {
    console.warn(
      "Razorpay credentials not configured; Razorpay rows fail this run",
    );
  }

  console.log(
    `Found ${stalePendingPayments.length} stale PENDING payments to reconcile, ${orphanCandidates.length} orphan candidate(s) past the orphan age, ${closedOrders.length} closed order(s) to re-read`,
  );

  const gatewayDeadlineAt = startedAt + SWEEP_START_DEADLINE_MS;
  for (const payment of cohort) {
    if (pastDeadline()) break;
    const needsGatewayRead =
      payment.paymentGateway === PaymentGateway.RAZORPAY &&
      !!payment.paymentIntent &&
      razorpayConfigured;
    if (
      needsGatewayRead &&
      gatewayDeadlineAt - Date.now() < GATEWAY_READ_HEADROOM_MS
    ) {
      break;
    }
    totalProcessed++;
    // A closed order another door is confirming keeps its place for the next run.
    let keepPlace = false;
    try {
      // #1861 P4b — every key is written each row ("none" when unknown), so a
      // captured error never carries a previous row's ids.
      Sentry.getCurrentScope().setTags({
        paymentId: payment.id,
        appointmentId: payment.appointment?.id ?? "none",
        gatewayOrderId: payment.paymentIntent ?? "none",
      });
      console.log(`\nReconciling payment ${payment.id}`);
      console.log(`   Gateway: ${payment.paymentGateway}`);
      console.log(`   Payment Intent: ${payment.paymentIntent}`);
      console.log(`   User: ${payment.user?.name || "Unknown"}`);
      console.log(`   Created: ${payment.createdAt.toISOString()}`);

      // Skip if no payment intent
      if (!payment.paymentIntent) {
        console.log(`   Skipping - no payment intent`);
        skippedCount++;
        continue;
      }

      if (
        payment.paymentStatus === PaymentStatus.EXPIRED &&
        closedOrderIds.has(payment.id)
      ) {
        if (!razorpayConfigured) {
          credsSkipped++;
          continue;
        }
        closedOrdersRead++;
        const held = await readClosedOrder(
          payment.paymentIntent,
          gatewayDeadlineAt,
        );
        if (held.kind === "gateway_error") {
          errors.push(
            `Payment ${payment.id}: Could not re-read closed order (${held.detail})`,
          );
          continue;
        }
        if (held.kind !== "captured") {
          console.log(`   Closed order holds ${held.kind} - nothing to do`);
          skippedCount++;
          continue;
        }
        // The row decides: a side payment still linked to its booking payment is
        // not refunded here. A parentless row (a booking order, or the tombstone
        // of a replaced order) is, whatever the capture's notes say.
        const flow = held.notes.type;
        const isSidePayment = Boolean(payment.parentPaymentId);
        if ((flow && NON_BOOKING_CAPTURE_TYPES.has(flow)) || isSidePayment) {
          errors.push(
            `Payment ${payment.id}: closed order ${payment.paymentIntent} holds a ${isSidePayment ? "overage side payment" : flow} capture no handler refunds here; refund by hand`,
          );
          continue;
        }
        try {
          if (
            await refundClosedOrderCapture(payment, held, gatewayDeadlineAt)
          ) {
            lateCaptures.push(payment.id);
            if (held.refundedPaise > 0) handRefunded.push(payment.id);
            reconciledCount++;
          } else {
            skippedCount++;
          }
        } catch (err) {
          // Another door holds the order's capture lock; the next run reads it again.
          if (isCaptureDeferred(err)) {
            console.log(`   Skipped: another door is confirming ${payment.id}`);
            skippedCount++;
            keepPlace = true;
            continue;
          }
          const msg = err instanceof Error ? err.message : String(err);
          errors.push(
            `Payment ${payment.id}: late capture not refunded: ${msg}`,
          );
          rowFailures.push({ id: payment.id, error: err });
        }
        continue;
      }

      // Query gateway for actual status. Razorpay's `notes`/`amountPaise` ride
      // along so a SUCCEEDED reconcile can drive the confirmation pipeline
      // instead of writing the status (ADR 21).
      let lookup: GatewayLookup;

      if (payment.paymentGateway === PaymentGateway.RAZORPAY) {
        if (!razorpayConfigured) {
          credsSkipped++;
          continue;
        }
        lookup = await getRazorpayPaymentStatus(
          payment.paymentIntent,
          gatewayDeadlineAt,
        );
      } else if (payment.createdAt < orphanCutoff) {
        lookup = {
          kind: "unknown_id",
          detail: `unsupported legacy gateway ${payment.paymentGateway}`,
        };
      } else {
        console.log(
          `   Skipping - unsupported gateway: ${payment.paymentGateway}`,
        );
        skippedCount++;
        continue;
      }

      // #1708 — an id the gateway does not know is terminal for this row, not a
      // run failure. #1757 — past the orphan age it is retired through the
      // abandoned-payments unit (expire, credits, hold); younger rows are only
      // reported, since the gateway may still be lagging.
      if (lookup.kind === "unknown_id") {
        if (payment.createdAt < orphanCutoff) {
          try {
            const { outcome, errors: retireErrors } =
              await retireOrphanPendingPayment(
                payment.id,
                payment.paymentIntent,
              );
            errors.push(...retireErrors);
            if (outcome === "retired") {
              console.warn(
                `   Gateway does not know ${payment.paymentIntent} (${lookup.detail}) - retired PENDING → EXPIRED`,
              );
              retiredCount++;
              retired.push(payment.id);
              await recordSystemEvent({
                category: "PAYMENT",
                severity: "WARN",
                message: `PAYMENT_ORPHAN_RETIRED: ${payment.id} (${payment.paymentGateway} ${payment.paymentIntent}): ${lookup.detail}`,
                context: {
                  paymentId: payment.id,
                  paymentGateway: payment.paymentGateway,
                  paymentIntent: payment.paymentIntent,
                  createdAt: payment.createdAt.toISOString(),
                },
              });
            } else {
              console.log(
                `   Skipped: payment ${payment.id} already transitioned by another writer`,
              );
              skippedCount++;
            }
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            console.error(`   Retire failed for ${payment.id}: ${msg}`);
            errors.push(`Payment ${payment.id}: ${msg}`);
          }
          continue;
        }
        console.warn(
          `   Gateway does not know ${payment.paymentIntent} (${lookup.detail}) - reported, not retried as a failure`,
        );
        unresolvableCount++;
        unresolvable.push(payment.id);
        continue;
      }

      if (lookup.kind === "gateway_error") {
        console.log(`   Could not get status from gateway - skipping`);
        errors.push(
          `Payment ${payment.id}: Could not query gateway status (${lookup.detail})`,
        );
        skippedCount++;
        continue;
      }

      const gatewayStatus = lookup;

      // Refunded at the gateway before any door confirmed it: the order ends refunded and never confirms.
      if (
        gatewayStatus.refundedPaise &&
        gatewayStatus.paymentId &&
        gatewayStatus.amountPaise !== undefined
      ) {
        const flow = gatewayStatus.notes?.type;
        if (
          payment.parentPaymentId ||
          (flow && NON_BOOKING_CAPTURE_TYPES.has(flow))
        ) {
          heldForRefund.push(payment.id);
          rowFailures.push({
            id: payment.id,
            error: `captured at the gateway but ${gatewayStatus.refundedPaise} of ${gatewayStatus.amountPaise} paise already refunded there; no handler closes a ${payment.parentPaymentId ? "side payment" : flow} here, refund the rest by hand`,
          });
          skippedCount++;
          continue;
        }
        const { expireGatewayRefundedOrder } =
          await import("@/lib/payments/webhooks/handlers");
        try {
          if (
            !(await expireGatewayRefundedOrder(
              payment.id,
              payment.paymentIntent,
            ))
          ) {
            console.log(`   Skipped: ${payment.id} moved on before its close`);
            skippedCount++;
            continue;
          }
          // Once expired, the closed-order cohort finishes a step this run could not.
          if (
            await refundClosedOrderCapture(
              payment,
              {
                kind: "captured",
                paymentId: gatewayStatus.paymentId,
                notes: gatewayStatus.notes ?? {},
                amountPaise: gatewayStatus.amountPaise,
                currency: gatewayStatus.currency,
                refundedPaise: gatewayStatus.refundedPaise,
              },
              gatewayDeadlineAt,
            )
          ) {
            handRefunded.push(payment.id);
          }
          reconciledCount++;
        } catch (err) {
          if (isCaptureDeferred(err)) {
            console.log(`   Skipped: another door is confirming ${payment.id}`);
            skippedCount++;
            keepPlace = true;
            continue;
          }
          const msg = err instanceof Error ? err.message : String(err);
          errors.push(
            `Payment ${payment.id}: capture refunded at the gateway not closed: ${msg}`,
          );
          rowFailures.push({ id: payment.id, error: err });
        }
        continue;
      }

      // Nothing ages a row out of the orphan cohort, so its routing failures page but never fail the run.
      const outsideWindow =
        orphanCandidateIds.has(payment.id) &&
        !stalePendingPayments.some((s) => s.id === payment.id);
      if (outsideWindow) {
        // Only a captured payment past the window is acted on; any other answer is left alone.
        if (gatewayStatus.status !== "captured") {
          console.log(
            `   Gateway knows the id (${gatewayStatus.status}) - outside the reconcile window, skipping`,
          );
          skippedCount++;
          continue;
        }
        // Moves money: falls through to the in-window capture routing, which confirms the late capture or refunds it.
        capturedOutsideWindow.push(payment.id);
        rowFailures.push({
          id: payment.id,
          error:
            "captured at the gateway but older than the reconcile window; routed through late-capture handling",
        });
      }

      console.log(`   Gateway status: ${gatewayStatus.status}`);

      // Map gateway status to our status
      const mappedStatus = mapGatewayStatus(
        payment.paymentGateway,
        gatewayStatus.status,
      );

      if (!mappedStatus) {
        console.log(`   Unknown gateway status - skipping`);
        skippedCount++;
        continue;
      }

      // Update if status changed
      if (mappedStatus !== payment.paymentStatus) {
        // SUCCEEDED goes through routeCapturedPayment, never a raw status write,
        // so confirmation, auto-refund guards, earnings and journaling all run.
        if (mappedStatus === PaymentStatus.SUCCEEDED) {
          const notes: Record<string, string> = {
            ...gatewayStatus.notes,
          };
          if (payment.appointment?.id) {
            if (!notes.userId && payment.userId) {
              notes.userId = payment.userId;
            }
            if (!notes.appointmentType && payment.appointment.appointmentType) {
              notes.appointmentType = payment.appointment.appointmentType;
            }
          }
          // Only a booking the capture must create needs its notes; a side
          // payment settles on its own rows.
          if (
            !payment.parentPaymentId &&
            !payment.appointment?.id &&
            !notes.appointmentType
          ) {
            const msg = `Cannot reconcile booking payment ${payment.id} to SUCCEEDED without linked appointment or creation notes`;
            console.error(`   ${msg}`);
            const missingCtxCorrelationId = `reconcile-missing-context:${payment.id}`;
            const alreadyReportedMissingCtx =
              typeof prisma.systemEvent?.findFirst === "function"
                ? await prisma.systemEvent
                    .findFirst({
                      where: {
                        correlationId: missingCtxCorrelationId,
                        createdAt: {
                          gte: new Date(Date.now() - 24 * 60 * 60 * 1000),
                        },
                      },
                      select: { id: true },
                    })
                    .catch(() => null)
                : null;
            if (!alreadyReportedMissingCtx) {
              await recordSystemEvent({
                category: "PAYMENT",
                severity: "ERROR",
                message: `PAYMENT_RECONCILE_MISSING_BOOKING_CONTEXT: ${msg}`,
                correlationId: missingCtxCorrelationId,
                context: {
                  paymentId: payment.id,
                  paymentGateway: payment.paymentGateway,
                  paymentIntent: payment.paymentIntent,
                },
              });
            }
            if (!outsideWindow) errors.push(`Payment ${payment.id}: ${msg}`);
            rowFailures.push({ id: payment.id, error: msg });
            continue;
          }
          try {
            const disposition = await routeCapturedPayment({
              orderId: payment.paymentIntent,
              notes,
              amountPaise: gatewayStatus.amountPaise,
              currency: gatewayStatus.currency,
              gatewayPaymentId: gatewayStatus.paymentId,
              method: gatewayStatus.method,
              captureTime: {
                kind: "payment_started",
                at: gatewayStatus.paymentStartedAt,
                decidesLate: true,
              },
            });
            // A parked capture leaves the row unconfirmed and out of later passes.
            if (isParkedOutcome(disposition)) {
              console.log(
                `   Parked: ${payment.id}'s capture is held for an operator, not confirmed`,
              );
              skippedCount++;
              continue;
            }
            console.log(`   Confirmed via pipeline: ${payment.id}`);
            reconciledCount++;
            succeededCount++;
          } catch (err) {
            // Another door holds the order, or its capture time is unproven; a
            // later run reads it again and decides it late once the evidence wait has passed.
            if (isCaptureDeferred(err)) {
              console.log(
                `   Skipped: ${payment.id} is not decided yet (${err.message})`,
              );
              skippedCount++;
              continue;
            }
            const msg = err instanceof Error ? err.message : String(err);
            console.error(`   Pipeline failed for ${payment.id}: ${msg}`);
            if (!outsideWindow) errors.push(`Payment ${payment.id}: ${msg}`);
            rowFailures.push({ id: payment.id, error: err });
          }
          continue;
        }

        // #776 — guard on the status we read. A webhook can transition this
        // payment (e.g. PENDING→SUCCEEDED) between the findMany and here; without
        // the predicate the reconcile would clobber that real transition back to
        // EXPIRED/FAILED. updateMany lets us add the guard; count===0 means another
        // writer already moved it — skip rather than overwrite.
        // A failed give-back (an engagement counter that cannot absorb it) rolls this payment
        // back and is collected; the rest of the cohort still runs.
        let claimed: { count: number };
        try {
          claimed = await prisma.$transaction(async (tx) => {
            const res = await tx.payment.updateMany({
              where: { id: payment.id, paymentStatus: payment.paymentStatus },
              data: {
                paymentStatus: mappedStatus,
              },
            });
            if (
              res.count > 0 &&
              (mappedStatus === PaymentStatus.FAILED ||
                mappedStatus === PaymentStatus.EXPIRED)
            ) {
              await reverseCreditsForPayment(payment.id, tx);
              if (payment.paymentStatus === PaymentStatus.PENDING) {
                await returnDiscountUse(tx, payment.id);
                await reverseBookingUtilization(tx, {
                  paymentId: payment.id,
                  reason: `Gateway reports ${mappedStatus}`,
                });
              }
            }
            return res;
          });
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          console.error(`   Expiry failed for ${payment.id}: ${msg}`);
          errors.push(`Payment ${payment.id}: ${msg}`);
          continue;
        }

        if (claimed.count === 0) {
          console.log(
            `   Skipped: payment ${payment.id} already transitioned by another writer`,
          );
          skippedCount++;
          continue;
        }

        console.log(
          `   Updated status: ${payment.paymentStatus} → ${mappedStatus}`,
        );
        reconciledCount++;

        if (mappedStatus === PaymentStatus.EXPIRED) {
          expiredCount++;
        } else if (mappedStatus === PaymentStatus.FAILED) {
          failedCount++;
        }
      } else {
        console.log(`   Status unchanged (${mappedStatus})`);
      }
    } finally {
      try {
        // Attempted timeouts rotate too; an unstarted candidate never reaches this block.
        if (!keepPlace) {
          await prisma.$executeRaw`UPDATE "Payment" SET "lastReconciledAt" = now() WHERE id = ${payment.id}`;
        }
      } catch (error) {
        errors.push(
          `Polling cursor Payment ${payment.id}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  // Summary
  console.log("\n📊 Payment Reconciliation Summary:");
  console.log(`   Total processed: ${cohort.length}`);
  console.log(`   Reconciled: ${reconciledCount}`);
  console.log(`   Succeeded (needs review): ${succeededCount}`);
  console.log(`   Failed: ${failedCount}`);
  console.log(`   Expired: ${expiredCount}`);
  console.log(`   Skipped: ${skippedCount}`);
  console.log(
    `   Unresolvable (gateway does not know the id): ${unresolvableCount}`,
  );
  console.log(`   Retired (orphan past the age cutoff): ${retiredCount}`);
  console.log(
    `   Closed orders re-read: ${closedOrdersRead}, late captures refunded: ${lateCaptures.length}`,
  );

  // Paged once per payment and failure kind, in one report per run; a failing row is read again every run.
  const rowFailureReport = await reportNewRowFailures({
    job: "reconcile-payment-status",
    subsystem: "payments",
    failures: rowFailures,
  });

  // One expected warning per run listing the ids, never one per row (#1757).
  if (retiredCount > 0) {
    reportSentryMessage(
      `reconcile-payment-status: retired ${retiredCount} orphan PENDING payment(s) the gateway does not know`,
      {
        subsystem: "payments",
        op: "reconcile-payment-status",
        expected: true,
        level: "warning",
        extra: { retired },
      },
    );
  }

  // A closed row leaves every cohort, so each payment is in one run's alert.
  if (handRefunded.length > 0) {
    reportSentryMessage(
      `reconcile-payment-status: ${handRefunded.length} capture(s) refunded at Razorpay before any confirmation closed as refunded, booking not confirmed`,
      {
        subsystem: "payments",
        op: "reconcile-payment-status",
        expected: true,
        level: "warning",
        extra: { handRefunded },
      },
    );
  }

  // The stuck ids come from a moving cohort, so dedupe on ids already
  // reported inside the window, not on the exact set. `expected: "true"` is
  // the tag the pager rule filters on.
  if (unresolvableCount > 0) {
    const message = `reconcile-payment-status: ${unresolvableCount} pending payments have gateway ids the gateway does not know`;
    await reportStandingFinding(
      {
        key: "reconcile-payment-status:unresolvable",
        ids: unresolvable,
        message,
      },
      () =>
        Sentry.captureMessage(message, {
          level: "warning",
          fingerprint: ["reconcile-payment-status", "unresolvable"],
          tags: { subsystem: "payments", expected: "true" },
          extra: { unresolvable },
        }),
    );
  }

  if (succeededCount > 0) {
    console.log(
      `\n⚠️ WARNING: ${succeededCount} payments were found to have succeeded!`,
    );
    console.log("   These may need manual appointment creation.");
  }

  if (credsSkipped > 0) {
    errors.push(
      `Razorpay credentials not configured: ${credsSkipped} Razorpay payment(s) not read`,
    );
  }

  return {
    success: errors.length === 0,
    totalProcessed,
    reconciledCount,
    succeededCount,
    failedCount,
    expiredCount,
    skippedCount,
    unresolvableCount,
    unresolvable,
    retiredCount,
    retired,
    closedOrdersRead,
    lateCaptures,
    capturedOutsideWindow,
    heldForRefund,
    handRefunded,
    newFailures: rowFailureReport.newFailures,
    repeatFailures: rowFailureReport.repeatFailures,
    heldFailures: rowFailureReport.heldFailures,
    errors,
    timestamp: new Date().toISOString(),
  };
}
