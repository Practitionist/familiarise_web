/**
 * Captured-but-uncredited wallet top-up reconciler (#785, task #23).
 *
 * confirmTopUp's body is a single $transaction (claim PENDING→CONFIRMED + wallet
 * credit + ledger post). If the ledger post fails the whole tx rolls back, so a
 * gateway-CAPTURED top-up reverts to PENDING and the gateway won't resend. Before
 * #785 the abandoned-cleanup cron then hard-deleted it, losing the org's money.
 *
 * confirmTopUp now stamps `capturedAt` + `gatewayPaymentId` OUTSIDE the tx, so a
 * captured-but-uncredited top-up keeps those even after a rollback. This job finds
 * those rows and re-runs the (idempotent) confirm to land the credit. A late capture
 * owed back to the card is one of those rows until its refund has gone through.
 * It credits only the payment Razorpay recorded on the top-up's order at its amount;
 * a mismatch is never credited. A capture is read at any age until it is credited or refunded.
 */
import type { Prisma } from "@prisma/client";
import { readGoLive } from "@/lib/payments/go-live";
import prisma, { type PrismaLike } from "@/lib/prisma";
import { confirmTopUp } from "@/lib/api/organizations/wallet";
import { withCronLock } from "@/lib/cron/with-cron-lock";
import { startDeadline, untilAborted } from "@/lib/cron/run-deadline";
import {
  readRazorpayPaymentCapture,
  type RazorpayPaymentCapture,
} from "@/lib/payments/core/razorpay";
import { reportSentryMessage } from "@/lib/observability/report";
import { LEAST_RECENTLY_RECONCILED } from "@/lib/payments/payouts/reconcile-cursor";
import { formatCurrencyAmount } from "@/utils/formatting";

export interface TopupCaptureSweepResult {
  success: boolean;
  scanned: number;
  recredited: number;
  /** Late captures the wallet could not take: confirmed as sent back to the card, not credited. */
  refundedToCard: number;
  stillFailing: number;
  /** Captures whose amount or order differs from the top-up's: never credited, listed in one alert per run. */
  mismatched: number;
  /** Mismatches Razorpay now reports refunded in full, closed in this run and never read again. */
  closed: number;
  /** Rows whose polling cursor could not be moved; the run still needs attention. */
  cursorFailures: number;
  errors: string[];
}

export interface TopupCaptureSweepOptions {
  /** Let confirmTopUp's own in-request path settle first. */
  graceMinutes?: number;
  limit?: number;
  /** When the request began; rows stop starting at the shared start deadline. */
  startedAt?: number;
}

const DEFAULT_GRACE_MINUTES = 5;

/**
 * Shared by the sweep's query and the ticker's idle probe. No lower age bound: the money is held until the
 * top-up is credited or the capture is refunded, and the read cursor keeps old failures from crowding out new ones.
 * Once the go-live moment has passed, a top-up opened on test keys is left out: the live keys can't read its payment.
 */
function orphanedTopupCaptureWhere(
  captureBefore: Date,
): Prisma.WalletTopUpWhereInput {
  const goLive = readGoLive();
  return {
    // FAILED is an abandoned row whose order captured late.
    status: { in: ["PENDING", "FAILED"] },
    gatewayPaymentId: { not: null },
    capturedAt: { lt: captureBefore },
    captureRefundedAt: null,
    ...(goLive.state === "set" &&
      captureBefore >= goLive.at && { createdAt: { gte: goLive.at } }),
  };
}

/** True when the sweep's default-window query would find at least one top-up. */
export async function hasOrphanedTopupCaptureWork(
  db: PrismaLike,
  now: Date,
  outOfTime: () => boolean,
): Promise<boolean> {
  if (outOfTime()) return true;
  const row = await db.walletTopUp.findFirst({
    where: orphanedTopupCaptureWhere(
      new Date(now.getTime() - DEFAULT_GRACE_MINUTES * 60_000),
    ),
    select: { id: true },
  });
  return row !== null;
}

// #476 — locked at the core so every entry (GH Actions / HTTP) shares one
// mutual exclusion; fail-closed: money state must not double-run unlocked.
export async function sweepOrphanedTopupCaptures(
  opts: TopupCaptureSweepOptions = {},
): Promise<TopupCaptureSweepResult> {
  return withCronLock(
    "sweep-orphaned-topup-captures",
    { failMode: "closed" },
    ({ signal }) => sweepOrphanedTopupCapturesUnlocked(opts, signal),
  );
}

/** A gateway read gets no less than this; a row with less time left waits for the next run. */
const GATEWAY_READ_FLOOR_MS = 3_000;
/** Razorpay statuses that prove the money was taken: a late capture refunded to the card reads `refunded`. */
const CAPTURED_STATUSES = new Set(["captured", "refunded"]);

/** Why a captured payment cannot credit this top-up, or null when it matches the order and the amount. */
function captureMismatch(
  t: { gatewayOrderId: string | null; amountPaise: number },
  capture: RazorpayPaymentCapture,
): string | null {
  if (!t.gatewayOrderId) return "the top-up has no order id to match";
  if (capture.orderId !== t.gatewayOrderId) {
    return `captured on order ${capture.orderId ?? "none"}, not ${t.gatewayOrderId}`;
  }
  if (capture.amountPaise !== t.amountPaise) {
    return `captured ${formatCurrencyAmount(capture.amountPaise, "INR")}, authorised ${formatCurrencyAmount(t.amountPaise, "INR")}`;
  }
  return null;
}

async function sweepOrphanedTopupCapturesUnlocked(
  opts: TopupCaptureSweepOptions,
  signal: AbortSignal,
): Promise<TopupCaptureSweepResult> {
  const graceMinutes = opts.graceMinutes ?? DEFAULT_GRACE_MINUTES;
  const limit = opts.limit ?? 200;
  const now = Date.now();
  const captureBefore = new Date(now - graceMinutes * 60_000);
  const stop = untilAborted(startDeadline(opts.startedAt ?? now), signal);
  const leftMs = () => (stop.until ?? Number.POSITIVE_INFINITY) - Date.now();

  // Captured (capturedAt + gatewayPaymentId set outside the tx) but not
  // CONFIRMED ⇒ the confirm/ledger post rolled back. `lt/gte` on capturedAt also
  // excludes null (null never satisfies a comparison in Postgres).
  const orphans = await prisma.walletTopUp.findMany({
    where: orphanedTopupCaptureWhere(captureBefore),
    select: {
      id: true,
      clientIdempotencyKey: true,
      gatewayOrderId: true,
      gatewayPaymentId: true,
      amountPaise: true,
    },
    // Rows that were read least recently come first, so mismatches never crowd out a newer capture.
    orderBy: [LEAST_RECENTLY_RECONCILED, { id: "asc" }],
    take: limit,
  });

  const errors: string[] = [];
  const mismatches: string[] = [];
  const closed: string[] = [];
  let scanned = 0;
  let recredited = 0;
  let refundedToCard = 0;
  let stillFailing = 0;
  let cursorFailures = 0;

  for (const t of orphans) {
    // A row not started is untouched and found again on the next run.
    if (stop() || leftMs() < GATEWAY_READ_FLOOR_MS) break;
    scanned++;
    try {
      // The amount comes from the gateway, so confirmTopUp's amount check compares two sources.
      const capture = await readRazorpayPaymentCapture(
        t.gatewayPaymentId!,
        Math.min(leftMs(), 10_000),
      );
      if (!CAPTURED_STATUSES.has(capture.status)) {
        stillFailing++;
        errors.push(
          `${t.clientIdempotencyKey}: payment ${t.gatewayPaymentId} is ${capture.status}, not captured`,
        );
        continue;
      }
      const mismatch = captureMismatch(t, capture);
      if (mismatch) {
        const line = `${t.clientIdempotencyKey} (payment ${t.gatewayPaymentId}): ${mismatch}`;
        if (capture.status !== "refunded") mismatches.push(line);
        else if (await closeRefundedMismatch(t)) closed.push(line);
        continue;
      }
      const result = await confirmTopUp(prisma, {
        clientIdempotencyKey: t.clientIdempotencyKey,
        gatewayPaymentId: t.gatewayPaymentId!,
        amountPaise: capture.amountPaise,
      });
      // confirmed=false ⇒ a concurrent path already CONFIRMED it, or its card refund is still pending (not stuck).
      if (result.lateCaptureRefund?.refundIssued === false) {
        stillFailing++;
        errors.push(
          `${t.clientIdempotencyKey}: the late capture's card refund could not be sent`,
        );
      } else if (result.confirmed && result.lateCaptureRefund) {
        refundedToCard++;
      } else if (result.confirmed) {
        recredited++;
        console.log(`✅ Re-credited captured top-up ${t.clientIdempotencyKey}`);
      }
    } catch (e) {
      stillFailing++;
      const msg = e instanceof Error ? e.message : String(e);
      errors.push(`${t.clientIdempotencyKey}: ${msg}`);
    } finally {
      if (!(await stampRead(t.id, errors))) cursorFailures++;
    }
  }

  reportMismatches(mismatches, closed);
  return {
    success: true,
    scanned,
    recredited,
    refundedToCard,
    stillFailing,
    mismatched: mismatches.length,
    closed: closed.length,
    cursorFailures,
    errors: [...errors, ...mismatches],
  };
}

/** Moves the polling cursor without touching `updatedAt`, which records business changes; false when it failed. */
async function stampRead(id: string, errors: string[]): Promise<boolean> {
  try {
    await prisma.$executeRaw`UPDATE "WalletTopUp" SET "lastReconciledAt" = now() WHERE id = ${id}`;
    return true;
  } catch (error) {
    errors.push(
      `Polling cursor WalletTopUp ${id}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return false;
  }
}

/** Closes a mismatch whose capture went back to the card in full; false when another run closed or confirmed it first. */
async function closeRefundedMismatch(t: {
  id: string;
  gatewayPaymentId: string | null;
}): Promise<boolean> {
  const { count } = await prisma.walletTopUp.updateMany({
    where: {
      id: t.id,
      status: { in: ["PENDING", "FAILED"] },
      gatewayPaymentId: t.gatewayPaymentId,
      captureRefundedAt: null,
    },
    data: { captureRefundedAt: new Date() },
  });
  return count === 1;
}

/** One alert per run naming every top-up whose capture cannot be credited, and every one closed as refunded. */
function reportMismatches(mismatches: string[], closed: string[]): void {
  if (mismatches.length === 0 && closed.length === 0) return;
  reportSentryMessage(
    `sweep-orphaned-topup-captures: ${mismatches.length} captured top-up(s) do not match their order or amount and were not credited; ${closed.length} closed as refunded in full`,
    {
      subsystem: "jobs",
      op: "sweep-orphaned-topup-captures",
      level: "error",
      expected: false,
      fingerprint: ["sweep-orphaned-topup-captures", "capture-mismatch"],
      extra: { mismatches, closed },
    },
  );
}
