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
import { raiseTakenMoney } from "@/lib/payments/dispute-taken-twice";
import { gatewayCashAccount } from "@/lib/payments/ledger/gateway-account";
import { postLedgerTxn } from "@/lib/payments/ledger/post";
import { createRazorpayRefund } from "@/lib/payments/core/razorpay";
import { isDefinitiveRefundRefusal } from "@/lib/payments/core/types";
import { recordGatewayRefunds } from "@/lib/payments/webhooks/gateway-refund-import";
import { GatewayCurrencyError } from "@/lib/payments/validation/currency-guards";
import { consoleRefundStep } from "@/lib/payments/parked-capture-retry";
import { BOOKING_FROZEN_DISPUTE_WHERE } from "@/lib/payments/dispute-status";
import {
  BOOKING_CAPTURE_CURRENCY,
  capturedAmountText,
} from "@/lib/payments/captured-amount";
import { unappliedCaptureKey } from "@/lib/payments/webhooks/unapplied-capture";

/** What the console's refund-to-source dialog sends, beside the reason every door asks for. */
export const parkedCaptureRefundBody = {
  gatewayPaymentId: z
    .string()
    .regex(/^pay_[A-Za-z0-9]+$/, "Name the gateway payment (pay_…)."),
};

/** The refund notes naming the console action that asked for it and the attempt it was sent under. */
export const PARKED_REFUND_OPS_NOTE = "parked_capture_ops_action";
export const PARKED_REFUND_ATTEMPT_NOTE = "parked_capture_attempt";

const notesRecord = z.record(z.string(), z.unknown());
const opsActionNote = z.string().uuid();
const attemptNote = z.coerce.number().int().positive();

/** The console action and attempt a gateway refund's notes name; null for any the notes do not name well-formed. */
export function consoleNotesOf(notes: unknown): {
  opsActionId: string | null;
  attempt: number | null;
} {
  const record = notesRecord.safeParse(notes);
  const fields = record.success ? record.data : {};
  const ops = opsActionNote.safeParse(fields[PARKED_REFUND_OPS_NOTE]);
  const attempt = attemptNote.safeParse(fields[PARKED_REFUND_ATTEMPT_NOTE]);
  return {
    opsActionId: ops.success ? ops.data : null,
    attempt: attempt.success ? attempt.data : null,
  };
}

/** The ledger key reversing the parked cash one gateway refund returned. */
export const parkedRefundReversalKey = (gatewayRefundId: string): string =>
  `unapplied-refund:${gatewayRefundId}`;

/**
 * The gateway keys of console attempt `attempt`: repeated requests of one attempt collapse onto one refund, and
 * the row's attempt counter never goes back, so a key is never reused. Receipts are at most 40 characters.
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
  takenBackMinor: true,
  status: true,
  closedAt: true,
  consoleAttempts: true,
  claimOpsActionId: true,
  claimAmountMinor: true,
  claimedAt: true,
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
  /** The console attempt it was sent under; null for a refund made at the gateway. */
  attempt: number | null;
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
 * is the row's compare-and-set on the state it read; then the refund row, then, for an INR capture whose refund
 * succeeded, the reversal of its parked cash. A report of the console's claimed attempt ends the claim. The row
 * closes once, when its refunds first return all of it. What a refund returned after a lost dispute had already
 * taken it is the dispute's money taken twice: the refund counts, and the gateway owes that part back.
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
  const claimed = capture.claimOpsActionId !== null;
  const endsClaim =
    claimed &&
    report.attempt !== null &&
    report.attempt === capture.consoleAttempts;
  const opsActionId = prior?.opsActionId ?? report.opsActionId;
  // A report naming who asked for a refund recorded without one fills it in.
  const names = prior !== null && prior.opsActionId === null && opsActionId;
  if (next === null && !endsClaim) {
    if (names) {
      await tx.parkedCaptureRefund.updateMany({
        where: { id: prior.id, opsActionId: null },
        data: { opsActionId },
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
  const twiceMinor = Math.max(
    0,
    refundedMinor + capture.takenBackMinor - capture.amountMinor,
  );
  const takenBackMinor = capture.takenBackMinor - twiceMinor;
  if (takenBackMinor < 0) {
    throw new ParkedCaptureOverRefundError(
      capture.gatewayPaymentId,
      report.gatewayRefundId,
    );
  }
  const full = refundedMinor + takenBackMinor === capture.amountMinor;
  const keepsClaim = claimed && !endsClaim && !full;
  const pending =
    (next ?? prior?.status) === RefundStatus.PENDING ||
    others.some((o) => o.status === RefundStatus.PENDING) ||
    keepsClaim;
  let status: ParkedCaptureRow["status"] = pending ? "REFUND_PENDING" : "OPEN";
  if (full) status = "REFUNDED";
  const closes = full && capture.status !== "REFUNDED";

  const moved = await tx.parkedCapture.updateMany({
    where: {
      id: capture.id,
      status: capture.status,
      refundedMinor: capture.refundedMinor,
      takenBackMinor: capture.takenBackMinor,
      consoleAttempts: capture.consoleAttempts,
      claimOpsActionId: capture.claimOpsActionId,
    },
    data: {
      status,
      refundedMinor,
      takenBackMinor,
      closedAt: full ? (closes ? new Date() : capture.closedAt) : null,
      ...(keepsClaim
        ? {}
        : { claimOpsActionId: null, claimAmountMinor: null, claimedAt: null }),
    },
  });
  if (moved.count !== 1) {
    throw new Error(
      `Parked capture ${capture.gatewayPaymentId} moved while its refund ${report.gatewayRefundId} was applied`,
    );
  }
  if (prior && next !== null) {
    const settled = await tx.parkedCaptureRefund.updateMany({
      where: { id: prior.id, status: prior.status },
      data: { status: next, opsActionId },
    });
    if (settled.count !== 1) {
      throw new Error(
        `Parked capture refund ${report.gatewayRefundId} moved while it was applied`,
      );
    }
  } else if (prior && names) {
    await tx.parkedCaptureRefund.updateMany({
      where: { id: prior.id, opsActionId: null },
      data: { opsActionId },
    });
  } else if (!prior && next !== null) {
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
  const reversedMinor = amountMinor - twiceMinor;
  if (
    succeeds &&
    reversedMinor > 0 &&
    capture.currency === BOOKING_CAPTURE_CURRENCY
  ) {
    await postLedgerTxn(tx, {
      idempotencyKey: parkedRefundReversalKey(report.gatewayRefundId),
      kind: "REFUND",
      description: `Parked capture ${capture.gatewayPaymentId} refunded to source (${report.gatewayRefundId})`,
      postings: [
        {
          account: { kind: "UNAPPLIED_RECEIPTS" },
          direction: "DEBIT",
          amountPaise: reversedMinor,
        },
        {
          account: gatewayCashAccount(),
          direction: "CREDIT",
          amountPaise: reversedMinor,
        },
      ],
    });
  }
  if (twiceMinor > 0) {
    const twice = capturedAmountText(twiceMinor, capture.currency);
    await raiseTakenMoney(
      tx,
      report.gatewayRefundId,
      twiceMinor,
      `${twice} of gateway refund ${report.gatewayRefundId} went out after the bank had already taken this held payment back, so the payer has that ${twice} twice. Ask Razorpay to return it, with proof of the refund and of the dispute.`,
      {
        gatewayPaymentId: capture.gatewayPaymentId,
        refundId: report.gatewayRefundId,
        takenTwicePaise: twiceMinor,
      },
    );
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

const refundInProgress = () =>
  new OpsRefusal(
    "REFUND_IN_PROGRESS",
    "A refund of this capture is pending at the gateway. Wait for it to be processed or to fail.",
  );

/** A console attempt as reserved on the row: everything its gateway request is built from. */
interface ReservedAttempt {
  attempt: number;
  /** The console action that reserved it; every request of the attempt names it in its notes. */
  initiatorOpsActionId: string;
  /** What the attempt refunds, in the capture's minor units, fixed when it was reserved. */
  amountMinor: number;
}

/** The gateway request of a reserved attempt; every retry of the attempt sends exactly this body under its keys. */
export function parkedRefundRequest(
  gatewayPaymentId: string,
  reserved: ReservedAttempt,
) {
  return {
    paymentIntentId: gatewayPaymentId,
    amount: reserved.amountMinor,
    reason: "parked capture refunded to source",
    metadata: {
      [PARKED_REFUND_OPS_NOTE]: reserved.initiatorOpsActionId,
      [PARKED_REFUND_ATTEMPT_NOTE]: String(reserved.attempt),
    },
    ...parkedRefundKeys(gatewayPaymentId, reserved.attempt),
  };
}

/**
 * Reserves the next console attempt before the gateway is asked: one compare-and-set moves an OPEN row to
 * REFUND_PENDING, takes the attempt from the row's counter and stores the initiating action and the amount, so
 * only the request that matched the row sends. A reservation whose request can no longer be answering, with no
 * refund pending, is resent as it was reserved.
 */
async function reserveConsoleAttempt(
  gatewayPaymentId: string,
  opsActionId: string,
): Promise<{ capture: ParkedCaptureRow; reserved: ReservedAttempt | null }> {
  return withSerializableRetry(() =>
    prisma.$transaction(async (tx) => {
      const capture = await findParkedCapture(tx, gatewayPaymentId);
      if (!capture) {
        throw new OpsRefusal(
          "NOT_PARKED",
          "No parked capture has this gateway payment id.",
          404,
        );
      }
      const pendingAtGateway = await tx.parkedCaptureRefund.count({
        where: { parkedCaptureId: capture.id, status: RefundStatus.PENDING },
      });
      const disputed = await tx.dispute.findFirst({
        // Open, or decided against us with what the bank took still unknown.
        where: { parkedCaptureId: capture.id, ...BOOKING_FROZEN_DISPUTE_WHERE },
        select: { id: true },
      });
      if (disputed) {
        throw new OpsRefusal(
          "DISPUTE_ACTIVE",
          "The payer’s bank is deciding about this payment. A refund now could pay them twice, so wait for its answer in Disputes.",
        );
      }
      const now = new Date();
      // The same rule the Backlog shows the action by.
      const step = consoleRefundStep(capture, pendingAtGateway, now);
      if (step === "refunded") return { capture, reserved: null };
      if (step === "first_attempt") {
        const reserved: ReservedAttempt = {
          attempt: capture.consoleAttempts + 1,
          initiatorOpsActionId: opsActionId,
          amountMinor:
            capture.amountMinor -
            capture.refundedMinor -
            capture.takenBackMinor,
        };
        const claimed = await tx.parkedCapture.updateMany({
          where: {
            id: capture.id,
            status: "OPEN",
            consoleAttempts: capture.consoleAttempts,
            claimOpsActionId: null,
          },
          data: {
            status: "REFUND_PENDING",
            consoleAttempts: reserved.attempt,
            claimOpsActionId: opsActionId,
            claimAmountMinor: reserved.amountMinor,
            claimedAt: now,
          },
        });
        if (claimed.count !== 1) throw refundInProgress();
        return { capture, reserved };
      }
      const { claimOpsActionId, claimAmountMinor, claimedAt } = capture;
      if (
        step !== "resend_attempt" ||
        claimOpsActionId === null ||
        claimAmountMinor === null ||
        claimedAt === null
      ) {
        throw refundInProgress();
      }
      const resent = await tx.parkedCapture.updateMany({
        where: {
          id: capture.id,
          status: "REFUND_PENDING",
          claimOpsActionId,
          claimedAt,
        },
        data: { claimedAt: now },
      });
      if (resent.count !== 1) throw refundInProgress();
      return {
        capture,
        reserved: {
          attempt: capture.consoleAttempts,
          initiatorOpsActionId: claimOpsActionId,
          amountMinor: claimAmountMinor,
        },
      };
    }, SERIALIZABLE_TX),
  );
}

/** Ends a reservation after a refusal that proves no gateway refund was created; its attempt stays spent. */
async function releaseConsoleAttempt(
  gatewayPaymentId: string,
  reserved: ReservedAttempt,
): Promise<void> {
  await withSerializableRetry(() =>
    prisma.$transaction(async (tx) => {
      const capture = await findParkedCapture(tx, gatewayPaymentId);
      if (
        !capture ||
        capture.claimOpsActionId !== reserved.initiatorOpsActionId ||
        capture.consoleAttempts !== reserved.attempt
      ) {
        return;
      }
      const pendingAtGateway = await tx.parkedCaptureRefund.count({
        where: { parkedCaptureId: capture.id, status: RefundStatus.PENDING },
      });
      await tx.parkedCapture.updateMany({
        where: {
          id: capture.id,
          status: "REFUND_PENDING",
          consoleAttempts: reserved.attempt,
          claimOpsActionId: reserved.initiatorOpsActionId,
        },
        data: {
          status: pendingAtGateway > 0 ? "REFUND_PENDING" : "OPEN",
          claimOpsActionId: null,
          claimAmountMinor: null,
          claimedAt: null,
        },
      });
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
 * The console's refund to source: records the refunds the gateway already holds for the capture, reserves the next
 * attempt (refusing while another is in flight or a refund is pending), writes the audit row REQUESTED, and sends
 * the reserved request at normal speed, then applies the gateway's answer as the webhook would. A definite refusal
 * releases the reservation; an unanswered call keeps it for discovery or a repeat click to resend unchanged.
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
  const { capture, reserved } = await reserveConsoleAttempt(
    gatewayPaymentId,
    opsActionId,
  );
  if (reserved === null) return answerOf(capture);
  try {
    await input.recordIntent({
      gatewayPaymentId,
      currency: capture.currency,
      amountMinor: reserved.amountMinor,
      attempt: reserved.attempt,
      initiatedBy: reserved.initiatorOpsActionId,
    });
  } catch (err) {
    await releaseConsoleAttempt(gatewayPaymentId, reserved);
    throw err;
  }

  let refunded: Awaited<ReturnType<typeof createRazorpayRefund>>;
  try {
    refunded = await createRazorpayRefund({
      ...parkedRefundRequest(gatewayPaymentId, reserved),
      expectedCurrency: capture.currency,
    });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    if (err instanceof GatewayCurrencyError) {
      // The gateway made a refund the books cannot take, so the reservation holds and no second one is sent.
      throw new OpsRefusal(
        "REFUND_CURRENCY_MISMATCH",
        `The gateway answered the refund in another currency than the capture's (${detail}), so it was not recorded. Check it at Razorpay.`,
        502,
      );
    }
    if (isDefinitiveRefundRefusal(err)) {
      await releaseConsoleAttempt(gatewayPaymentId, reserved);
      throw new OpsRefusal(
        "GATEWAY_REFUSED",
        `The gateway refused the refund: ${detail}`,
        502,
      );
    }
    // An unanswered request is an unknown result: the reservation holds until the gateway's record is read.
    throw new OpsRefusal(
      "GATEWAY_UNANSWERED",
      `The gateway did not answer (${detail}). The refund stays pending until its record arrives; if none does, try again in a few minutes.`,
      502,
    );
  }
  const notes = consoleNotesOf(refunded.metadata);
  const report: ParkedRefundReport = {
    gatewayRefundId: refunded.refundId,
    amountMinor: refunded.amount,
    status: refunded.status,
    opsActionId: notes.opsActionId ?? reserved.initiatorOpsActionId,
    attempt: notes.attempt ?? reserved.attempt,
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
