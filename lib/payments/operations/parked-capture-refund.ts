/**
 * Refund to source for a parked capture: whichever of the console action, the refund webhook, refund discovery
 * or `recordGatewayRefunds` reports a gateway refund first applies it through `applyParkedCaptureRefund`, so
 * every route ends in one refund row, one reversal of the parked cash and one closure.
 */
import { Prisma, RefundStatus } from "@prisma/client";
import { z } from "zod";

import prisma, { type Tx } from "@/lib/prisma";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import { withSerializableRetry } from "@/lib/db/serializable-retry";
import { recordSystemEvent } from "@/lib/enterprise/system-events";
import { gatewayCashAccount } from "@/lib/payments/ledger/gateway-account";
import { postLedgerTxn } from "@/lib/payments/ledger/post";
import { createRazorpayRefund } from "@/lib/payments/core/razorpay";
import { recordGatewayRefunds } from "@/lib/payments/webhooks/gateway-refund-import";
import {
  BOOKING_CAPTURE_CURRENCY,
  capturedAmountText,
  unappliedCaptureKey,
} from "@/lib/payments/webhooks/unapplied-capture";

/** What the console's refund-to-source dialog sends, beside the reason every door asks for. */
export const parkedCaptureRefundBody = {
  gatewayPaymentId: z
    .string()
    .regex(/^pay_[A-Za-z0-9]+$/, "Name the gateway payment (pay_…)."),
};

/** The refund note naming the console action that asked for it. */
export const PARKED_REFUND_OPS_NOTE = "parked_capture_ops_action";

/** The console action a gateway refund's notes name, when they name a well-formed one. */
export function opsActionOfNotes(
  notes: Record<string, string> | undefined,
): string | null {
  const parsed = z.string().uuid().safeParse(notes?.[PARKED_REFUND_OPS_NOTE]);
  return parsed.success ? parsed.data : null;
}

/** The ledger key reversing the parked cash one gateway refund returned. */
export const parkedRefundReversalKey = (gatewayRefundId: string): string =>
  `unapplied-refund:${gatewayRefundId}`;

/**
 * The gateway keys of attempt `attempt`: the idempotency header collapses repeated clicks onto one refund, and a
 * refund the bank failed moves the next attempt to a fresh key. Receipts are at most 40 characters.
 */
export function parkedRefundKeys(
  gatewayPaymentId: string,
  attempt: number,
): { idempotencyKey: string; receipt?: string } {
  const receipt = `parked_${gatewayPaymentId}_${attempt}`;
  return {
    idempotencyKey: `parked-${gatewayPaymentId}-${attempt}`,
    ...(receipt.length <= 40 ? { receipt } : {}),
  };
}

const PARKED_SELECT = {
  id: true,
  gatewayPaymentId: true,
  gatewayOrderId: true,
  currency: true,
  amountMinor: true,
  refundedMinor: true,
  status: true,
  closedAt: true,
} as const;

export function findParkedCapture(
  db: Pick<Tx, "parkedCapture">,
  gatewayPaymentId: string,
) {
  return db.parkedCapture.findUnique({
    where: { gatewayPaymentId },
    select: PARKED_SELECT,
  });
}
export type ParkedCaptureRow = NonNullable<
  Awaited<ReturnType<typeof findParkedCapture>>
>;

export interface ParkedRefundReport {
  gatewayRefundId: string;
  /** In the capture's minor units. */
  amountMinor: number;
  status: RefundStatus;
  /** The console action that asked for it; null for a refund made at the gateway. */
  opsActionId: string | null;
}

/** A refund that would return more than the capture held; Postgres refuses it too. */
export class ParkedCaptureOverRefundError extends Error {
  constructor(gatewayPaymentId: string, gatewayRefundId: string) {
    super(
      `Gateway refund ${gatewayRefundId} would return more than parked capture ${gatewayPaymentId} holds`,
    );
    this.name = "ParkedCaptureOverRefundError";
  }
}

/**
 * The status a refund moves to, or null when the report changes nothing: only PENDING moves on, and a FAILED
 * refund whose money left after all settles. A SUCCEEDED refund is final.
 */
function nextRefundStatus(
  prior: RefundStatus | null,
  incoming: RefundStatus,
): RefundStatus | null {
  if (prior === null) return incoming;
  if (prior === incoming) return null;
  if (prior === RefundStatus.PENDING) return incoming;
  if (prior === RefundStatus.FAILED && incoming === RefundStatus.SUCCEEDED) {
    return incoming;
  }
  return null;
}

/**
 * Records one gateway refund of a parked capture in the caller's Serializable transaction. The single commit point
 * is the row's compare-and-set on the status and refunded total it read; then the refund row, then, for an INR
 * capture whose refund succeeded, the reversal of its parked cash. The row closes once, when its refunds first
 * return all of it.
 */
export async function applyParkedCaptureRefund(
  tx: Tx,
  capture: ParkedCaptureRow,
  report: ParkedRefundReport,
): Promise<"applied" | "unchanged"> {
  const prior = await tx.parkedCaptureRefund.findUnique({
    where: { gatewayRefundId: report.gatewayRefundId },
    select: {
      id: true,
      parkedCaptureId: true,
      status: true,
      amountMinor: true,
      opsActionId: true,
    },
  });
  if (prior && prior.parkedCaptureId !== capture.id) {
    throw new Error(
      `Gateway refund ${report.gatewayRefundId} belongs to another parked capture`,
    );
  }
  const next = nextRefundStatus(prior?.status ?? null, report.status);
  const opsActionId = prior?.opsActionId ?? report.opsActionId;
  if (next === null) {
    // The action's own answer, arriving after the webhook recorded the refund, names who asked for it.
    if (prior && prior.opsActionId === null && report.opsActionId) {
      await tx.parkedCaptureRefund.updateMany({
        where: { id: prior.id, opsActionId: null },
        data: { opsActionId: report.opsActionId },
      });
    }
    return "unchanged";
  }

  const amountMinor = prior?.amountMinor ?? report.amountMinor;
  const others = await tx.parkedCaptureRefund.findMany({
    where: {
      parkedCaptureId: capture.id,
      NOT: { gatewayRefundId: report.gatewayRefundId },
    },
    select: { gatewayRefundId: true, status: true },
  });
  const succeeds = next === RefundStatus.SUCCEEDED;
  const refundedMinor = capture.refundedMinor + (succeeds ? amountMinor : 0);
  if (refundedMinor > capture.amountMinor) {
    throw new ParkedCaptureOverRefundError(
      capture.gatewayPaymentId,
      report.gatewayRefundId,
    );
  }
  const pending =
    next === RefundStatus.PENDING ||
    others.some((o) => o.status === RefundStatus.PENDING);
  let status: ParkedCaptureRow["status"] = pending ? "REFUND_PENDING" : "OPEN";
  if (refundedMinor === capture.amountMinor) status = "REFUNDED";
  // The row closes once, when its refunds first return all of it; a later report keeps the closing facts.
  const closes = status === "REFUNDED" && capture.status !== "REFUNDED";

  const moved = await tx.parkedCapture.updateMany({
    where: {
      id: capture.id,
      status: capture.status,
      refundedMinor: capture.refundedMinor,
    },
    data: {
      status,
      refundedMinor,
      closedAt:
        status === "REFUNDED" ? (closes ? new Date() : capture.closedAt) : null,
    },
  });
  if (moved.count !== 1) {
    throw new Error(
      `Parked capture ${capture.gatewayPaymentId} moved while its refund ${report.gatewayRefundId} was applied`,
    );
  }
  if (prior) {
    const settled = await tx.parkedCaptureRefund.updateMany({
      where: { id: prior.id, status: prior.status },
      data: { status: next, opsActionId },
    });
    if (settled.count !== 1) {
      throw new Error(
        `Parked capture refund ${report.gatewayRefundId} moved while it was applied`,
      );
    }
  } else {
    await tx.parkedCaptureRefund.create({
      data: {
        parkedCaptureId: capture.id,
        gatewayRefundId: report.gatewayRefundId,
        amountMinor: BigInt(amountMinor),
        status: next,
        opsActionId,
      },
    });
  }
  if (succeeds && capture.currency === BOOKING_CAPTURE_CURRENCY) {
    await postLedgerTxn(tx, {
      idempotencyKey: parkedRefundReversalKey(report.gatewayRefundId),
      kind: "REFUND",
      description: `Parked capture ${capture.gatewayPaymentId} refunded to source (${report.gatewayRefundId})`,
      postings: [
        {
          account: { kind: "UNAPPLIED_RECEIPTS" },
          direction: "DEBIT",
          amountPaise: amountMinor,
        },
        {
          account: gatewayCashAccount(),
          direction: "CREDIT",
          amountPaise: amountMinor,
        },
      ],
    });
  }
  if (closes) {
    const refundIds = [
      ...others
        .filter((o) => o.status === RefundStatus.SUCCEEDED)
        .map((o) => o.gatewayRefundId),
      report.gatewayRefundId,
    ];
    const by = opsActionId
      ? `the console action ${opsActionId}`
      : "a refund made at the gateway";
    await recordSystemEvent({
      db: tx,
      strict: true,
      category: "PAYMENT",
      severity: "INFO",
      message: `GATEWAY_CAPTURE_REFUNDED: ${capturedAmountText(capture.amountMinor, capture.currency)} captured as ${capture.gatewayPaymentId} went back to its source as ${refundIds.join(", ")}; closed by ${by}.`,
      correlationId: unappliedCaptureKey(capture.gatewayPaymentId),
      context: {
        gatewayPaymentId: capture.gatewayPaymentId,
        gatewayRefundIds: refundIds,
        closedByOpsActionId: opsActionId,
      },
    });
  }
  return "applied";
}

const SERIALIZABLE_TX = {
  isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
  maxWait: 10_000,
  timeout: 15_000,
} as const;

/** Applies a refund the console action got back from the gateway, in its own Serializable transaction. */
export function recordParkedCaptureRefund(
  gatewayPaymentId: string,
  report: ParkedRefundReport,
): Promise<"applied" | "unchanged" | "not_parked"> {
  return withSerializableRetry(() =>
    prisma.$transaction(async (tx) => {
      const capture = await findParkedCapture(tx, gatewayPaymentId);
      if (!capture) return "not_parked" as const;
      return applyParkedCaptureRefund(tx, capture, report);
    }, SERIALIZABLE_TX),
  );
}

/** How long the action may spend reading the gateway's refunds of the capture. */
const GATEWAY_READ_BUDGET_MS = 8_000;

export interface ParkedRefundAnswer {
  gatewayPaymentId: string;
  currency: string;
  captureStatus: ParkedCaptureRow["status"];
  /** The refund this click asked for; absent when the capture was already refunded. */
  gatewayRefundId?: string;
  refundStatus?: RefundStatus;
  amountMinor?: number;
}

const answerOf = (capture: ParkedCaptureRow): ParkedRefundAnswer => ({
  gatewayPaymentId: capture.gatewayPaymentId,
  currency: capture.currency,
  captureStatus: capture.status,
});

/**
 * The console's refund to source: records the refunds the gateway already holds for the capture, refuses while
 * one is pending, and otherwise refunds what is still held at normal speed under the attempt's keys, then applies
 * the gateway's answer as the webhook would. A capture already refunded answers its stored state.
 */
export async function refundParkedCaptureToSource(input: {
  gatewayPaymentId: string;
  opsActionId: string;
  /** Writes the audit row as REQUESTED before the gateway is asked to move money. */
  recordIntent: (detail: Prisma.InputJsonObject) => Promise<void>;
}): Promise<ParkedRefundAnswer> {
  const { gatewayPaymentId, opsActionId } = input;
  const parked = await findParkedCapture(prisma, gatewayPaymentId);
  if (!parked) {
    throw new OpsRefusal(
      "NOT_PARKED",
      "No parked capture has this gateway payment id.",
      404,
    );
  }
  if (parked.status === "REFUNDED") return answerOf(parked);

  await recordGatewayRefunds(
    parked.gatewayOrderId || gatewayPaymentId,
    gatewayPaymentId,
    Date.now() + GATEWAY_READ_BUDGET_MS,
  );
  const capture = await findParkedCapture(prisma, gatewayPaymentId);
  if (!capture || capture.status === "REFUNDED")
    return answerOf(capture ?? parked);
  if (capture.status === "REFUND_PENDING") {
    throw new OpsRefusal(
      "REFUND_IN_PROGRESS",
      "A refund of this capture is pending at the gateway. Wait for it to be processed or to fail.",
    );
  }
  const amountMinor = capture.amountMinor - capture.refundedMinor;
  const failed = await prisma.parkedCaptureRefund.count({
    where: { parkedCaptureId: capture.id, status: RefundStatus.FAILED },
  });
  const attempt = failed + 1;
  await input.recordIntent({
    gatewayPaymentId,
    currency: capture.currency,
    amountMinor,
    attempt,
  });

  const refunded = await createRazorpayRefund({
    paymentIntentId: gatewayPaymentId,
    amount: amountMinor,
    reason: "parked capture refunded to source",
    metadata: { [PARKED_REFUND_OPS_NOTE]: opsActionId },
    ...parkedRefundKeys(gatewayPaymentId, attempt),
  }).catch((err: unknown) => {
    throw new OpsRefusal(
      "GATEWAY_REFUSED",
      `The gateway did not take the refund: ${err instanceof Error ? err.message : String(err)}`,
      502,
    );
  });
  const report: ParkedRefundReport = {
    gatewayRefundId: refunded.refundId,
    amountMinor: refunded.amount,
    status: refunded.status,
    opsActionId,
  };
  await recordParkedCaptureRefund(gatewayPaymentId, report);
  const after = await findParkedCapture(prisma, gatewayPaymentId);
  return {
    ...answerOf(after ?? capture),
    gatewayRefundId: report.gatewayRefundId,
    refundStatus: report.status,
    amountMinor: report.amountMinor,
  };
}
