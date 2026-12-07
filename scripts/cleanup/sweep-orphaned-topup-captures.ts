/**
 * Re-drives `confirmTopUp` for top-ups captured at the gateway but never credited,
 * using the payment and amount Razorpay actually captured. A capture whose amount
 * differs from the authorised one is parked: noted on the row, audited, never credited.
 */
import type { Prisma } from "@prisma/client";
import prisma, { type PrismaLike } from "@/lib/prisma";
import {
  confirmTopUp,
  parseMintedOrderId,
} from "@/lib/api/organizations/wallet";
import { PARKED_TOPUP_NOTE } from "@/lib/backoffice/queue-predicates";
import { startDeadline } from "@/lib/cron/run-deadline";
import { withCronLock } from "@/lib/cron/with-cron-lock";
import { readRazorpayOrderHolding } from "@/lib/payments/core/razorpay";
import { reportSentryError } from "@/lib/observability/report";
import { AUDIT_ACTIONS } from "@/lib/enterprise/audit-actions";
import { formatCurrencyAmount } from "@/utils/formatting";

export interface TopupCaptureSweepResult {
  success: boolean;
  scanned: number;
  recredited: number;
  stillFailing: number;
  /** Captures whose amount differs from the authorised one; never credited. */
  parked: number;
  errors: string[];
}

export interface TopupCaptureSweepOptions {
  /** Let confirmTopUp's own in-request path settle first. */
  graceMinutes?: number;
  /** Long tail — the money is real; don't silently drop very old captures. */
  maxAgeHours?: number;
  limit?: number;
  /** When the request began; no row starts once less than a gateway read's floor is left before the start deadline. */
  startedAt?: number;
}

const DEFAULT_GRACE_MINUTES = 5;
const DEFAULT_MAX_AGE_HOURS = 720; // 30 days
// An order read answers in well under a second; with less than this left it would only time out into a false 207.
const GATEWAY_READ_FLOOR_MS = 3_000;

/** Shared by the sweep's query and the ticker's idle probe. */
function orphanedTopupCaptureWhere(
  captureBefore: Date,
  tooOld: Date,
): Prisma.WalletTopUpWhereInput {
  return {
    // FAILED is an abandoned row whose order captured late.
    status: { in: ["PENDING", "FAILED"] },
    providerPaymentId: { not: null },
    capturedAt: { lt: captureBefore, gte: tooOld },
    // The explicit null arm keeps null-notes rows: SQL `NOT (NULL LIKE ...)` is NULL.
    OR: [{ notes: null }, { NOT: { notes: { contains: PARKED_TOPUP_NOTE } } }],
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
      new Date(now.getTime() - DEFAULT_MAX_AGE_HOURS * 3_600_000),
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
    () => sweepOrphanedTopupCapturesUnlocked(opts),
  );
}

async function sweepOrphanedTopupCapturesUnlocked(
  opts: TopupCaptureSweepOptions = {},
): Promise<TopupCaptureSweepResult> {
  const graceMinutes = opts.graceMinutes ?? DEFAULT_GRACE_MINUTES;
  const maxAgeHours = opts.maxAgeHours ?? DEFAULT_MAX_AGE_HOURS;
  const limit = opts.limit ?? 25;
  const pastDeadline = startDeadline(opts.startedAt);
  const now = Date.now();
  const captureBefore = new Date(now - graceMinutes * 60_000);
  const tooOld = new Date(now - maxAgeHours * 3_600_000);

  // Captured (capturedAt + providerPaymentId set outside the tx) but not
  // CONFIRMED ⇒ the confirm/ledger post rolled back. `lt/gte` on capturedAt also
  // excludes null (null never satisfies a comparison in Postgres).
  const orphans = await prisma.walletTopUp.findMany({
    where: orphanedTopupCaptureWhere(captureBefore, tooOld),
    select: {
      id: true,
      billingAccountId: true,
      notes: true,
      providerOrderId: true,
      providerPaymentId: true,
      amountPaise: true,
    },
    orderBy: { capturedAt: "asc" },
    take: limit,
  });

  const errors: string[] = [];
  const parkedOrders: string[] = [];
  const auditFailures: string[] = [];
  let scanned = 0;
  let recredited = 0;
  let stillFailing = 0;
  const leftMs = () => (pastDeadline.until ?? 0) - Date.now();

  for (const t of orphans) {
    // A row not started is untouched and found again on the next run.
    if (leftMs() < GATEWAY_READ_FLOOR_MS) break;
    scanned++;
    try {
      const orderId = parseMintedOrderId(t.notes);
      if (!orderId) {
        stillFailing++;
        errors.push(
          `${t.providerOrderId}: no minted order id; capture cannot be verified`,
        );
        continue;
      }
      // Bounded by the start deadline; a failed or timed-out read throws before any write, so the row waits for the next run.
      const holding = await readRazorpayOrderHolding(
        orderId,
        Math.max(1, leftMs()),
      );
      if (holding.kind !== "captured") {
        stillFailing++;
        errors.push(
          `${t.providerOrderId}: order ${orderId} holds no capture (${holding.kind})`,
        );
        continue;
      }
      if (holding.paymentId !== t.providerPaymentId) {
        stillFailing++;
        errors.push(
          `${t.providerOrderId}: captured payment ${holding.paymentId} is not the recorded ${t.providerPaymentId}`,
        );
        continue;
      }
      if (holding.amountPaise !== t.amountPaise) {
        if (await parkMismatch(t, holding)) {
          // Once the note commits the row is parked; an audit failure rides the run's Sentry report.
          parkedOrders.push(t.providerOrderId);
          errors.push(
            `${t.providerOrderId}: captured ${holding.amountPaise} paise, authorised ${t.amountPaise}; parked`,
          );
          try {
            await auditMismatch(t, holding);
          } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            auditFailures.push(`${t.providerOrderId}: ${msg}`);
            errors.push(`${t.providerOrderId}: mismatch audit failed: ${msg}`);
          }
        } else {
          stillFailing++;
          errors.push(
            `${t.providerOrderId}: changed while parking a capture mismatch`,
          );
        }
        continue;
      }
      const result = await confirmTopUp(prisma, {
        providerOrderId: t.providerOrderId,
        providerPaymentId: holding.paymentId,
        amountPaise: holding.amountPaise,
      });
      // confirmed=false ⇒ a concurrent path already CONFIRMED it (not stuck).
      if (result.confirmed) {
        recredited++;
        console.log(`✅ Re-credited captured top-up ${t.providerOrderId}`);
      }
    } catch (e) {
      stillFailing++;
      const msg = e instanceof Error ? e.message : String(e);
      errors.push(`${t.providerOrderId}: ${msg}`);
    }
  }

  // A parked row leaves the sweep, so each mismatch is reported once, in one event per run.
  if (parkedOrders.length > 0) {
    reportSentryError(
      new Error(
        `sweep-orphaned-topup-captures: ${parkedOrders.length} captured top-up(s) parked on an amount mismatch`,
      ),
      {
        subsystem: "payments",
        tags: { job: "sweep-orphaned-topup-captures" },
        extra: {
          orders: parkedOrders.slice(0, 10),
          auditFailures: auditFailures.slice(0, 10),
        },
        fingerprint: ["sweep-orphaned-topup-captures", "amount-mismatch"],
      },
    );
  }

  return {
    success: true,
    scanned,
    recredited,
    stillFailing,
    parked: parkedOrders.length,
    errors,
  };
}

/** Notes the mismatch on the row (CAS on its notes); false when the row changed. */
async function parkMismatch(
  t: {
    id: string;
    billingAccountId: string;
    notes: string | null;
    providerOrderId: string;
    amountPaise: number;
  },
  holding: { paymentId: string; amountPaise: number },
): Promise<boolean> {
  const parked = await prisma.walletTopUp.updateMany({
    where: {
      id: t.id,
      status: { in: ["PENDING", "FAILED"] },
      providerPaymentId: holding.paymentId,
      notes: t.notes,
    },
    data: {
      // `parkedTopUpNote` reads this format back for the Stuck work queue.
      notes: `${t.notes}; ${PARKED_TOPUP_NOTE}: captured ${holding.amountPaise} paise as ${holding.paymentId} at ${new Date().toISOString()}`,
    },
  });
  return parked.count === 1;
}

/** Writes the organisation's mismatch audit row; throws when it cannot. */
async function auditMismatch(
  t: { billingAccountId: string; providerOrderId: string; amountPaise: number },
  holding: { paymentId: string; amountPaise: number },
): Promise<void> {
  const account = await prisma.billingAccount.findUnique({
    where: { id: t.billingAccountId },
    select: { ownerOrgId: true },
  });
  if (!account)
    throw new Error(`billing account ${t.billingAccountId} not found`);
  await prisma.orgAuditLog.create({
    data: {
      organizationId: account.ownerOrgId,
      actorMembershipId: null,
      category: "WALLET",
      action: AUDIT_ACTIONS.WALLET.WALLET_TOPUP,
      description: `Top-up amount mismatch: ${formatCurrencyAmount(t.amountPaise, "INR")} expected, ${formatCurrencyAmount(holding.amountPaise, "INR")} charged`,
      details: {
        walletEntryOrderId: t.providerOrderId,
        providerPaymentId: holding.paymentId,
        authorizedAmountPaise: t.amountPaise,
        gatewayAmountPaise: holding.amountPaise,
      },
    },
  });
}
