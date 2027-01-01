import type { PrismaLike, Tx } from "@/lib/prisma";
import { webinarSaleClosed } from "@/lib/booking/webinar-sale";
import { recordSystemEventSafe } from "@/lib/enterprise/system-events";
import { readGoLive } from "@/lib/payments/go-live";
import { signedCaptureEventTime } from "@/schemas/webhooks/razorpay";
import { CaptureLockBusyError } from "@/lib/payments/webhooks/capture-lock";

/** With no signed capture event stored this long after the last instant an in-time capture could happen, the capture counts as late. */
export const UNPROVEN_CAPTURE_LATE_AFTER_MS = 15 * 60_000;

/**
 * What a door knows of when the gateway took the money. Only a signed capture event's own time is the
 * capture time; a fetched payment carries only when it started.
 */
export type CaptureTimeEvidence =
  | { kind: "signed_event"; at: Date }
  | {
      kind: "payment_started";
      /** Absent when the door could not read the payment's start. */
      at?: Date;
      /** This door decides the capture late when no signed event is stored {@link UNPROVEN_CAPTURE_LATE_AFTER_MS} after the later of the hold's end and the sale close. */
      decidesLate?: boolean;
    };

/** The capture time decides this confirmation and no evidence proves it yet; the transaction wrote nothing. */
export class CaptureTimeUnknownError extends Error {
  constructor(readonly orderId: string) {
    super(`The capture time of order ${orderId} is not proven yet`);
    this.name = "CaptureTimeUnknownError";
  }
}

/** Razorpay could not say what it has refunded of a capture, so no door may confirm it yet; nothing was written. */
export class GatewayRefundsUnreadError extends Error {
  constructor(
    readonly gatewayPaymentId: string,
    options?: { cause?: unknown },
  ) {
    super(
      `Razorpay could not say what it refunded of ${gatewayPaymentId}`,
      options,
    );
    this.name = "GatewayRefundsUnreadError";
  }
}

/** The capture is not decided yet and nothing was written: every door answers pending and a later pass decides it. */
export function isCaptureDeferred(
  error: unknown,
): error is
  CaptureLockBusyError | CaptureTimeUnknownError | GatewayRefundsUnreadError {
  return (
    error instanceof CaptureLockBusyError ||
    error instanceof CaptureTimeUnknownError ||
    error instanceof GatewayRefundsUnreadError
  );
}

/** The earliest time a signed `payment.captured` or `order.paid` for this payment stored in the inbox carries. */
export async function storedCaptureTime(
  tx: Pick<PrismaLike, "webhookEvent">,
  ids: {
    orderId: string | null;
    gatewayPaymentId?: string | null;
    /** No gateway event for the payment can be stored before its own row was. */
    receivedSince: Date;
  },
): Promise<Date | undefined> {
  // An inbox id is `<event>:<entity id>:<Razorpay event id or body hash>`; the last part is not known here.
  const prefixes = [
    ...(ids.gatewayPaymentId
      ? [
          `payment.captured:${ids.gatewayPaymentId}:`,
          `order.paid:${ids.gatewayPaymentId}:`,
        ]
      : []),
    ...(ids.orderId ? [`order.paid:${ids.orderId}:`] : []),
  ];
  const rows = await tx.webhookEvent.findMany({
    where: {
      provider: "RAZORPAY",
      receivedAt: { gte: ids.receivedSince },
      eventType: { in: ["payment.captured", "order.paid"] },
      signature: { not: null },
      OR: prefixes.map((prefix) => ({ eventId: { startsWith: prefix } })),
    },
    select: { payload: true },
  });
  const times = rows
    .map((row) => signedCaptureEventTime(row.payload))
    .filter((at): at is Date => at !== undefined);
  return times.length > 0
    ? new Date(Math.min(...times.map((at) => at.getTime())))
    : undefined;
}

/**
 * The instant a capture is dated by: its signed event's time, else that of a signed event stored in the inbox,
 * else the payment's start, the nearest gateway time a fetched payment carries. Undefined when none is known.
 */
export async function captureInstant(
  tx: Tx,
  args: {
    evidence: CaptureTimeEvidence;
    orderId: string | null;
    gatewayPaymentId: string;
    /** When the payable was created: bounds the inbox read when the payment's start is not known. */
    payableSince: Date;
  },
): Promise<Date | undefined> {
  const { evidence, orderId, gatewayPaymentId, payableSince } = args;
  if (evidence.kind === "signed_event") return evidence.at;
  const signedAt = await storedCaptureTime(tx, {
    orderId,
    gatewayPaymentId,
    receivedSince: evidence.at ?? payableSince,
  });
  return signedAt ?? evidence.at;
}

/**
 * What `Payment.capturedAt` is stamped with: our own clock, unless the money is or may be from before the go-live
 * moment. Then it is the gateway's time, or the last instant before the moment when the gateway gave none, so a
 * capture processed late never turns practice money into real money. An unproven one is left to a person.
 */
export async function captureStamp(
  tx: Tx,
  args: {
    evidence: CaptureTimeEvidence | undefined;
    orderId: string | null;
    gatewayPaymentId: string | undefined;
    /** The order's own row; an order made after the moment cannot hold practice money. */
    payable: { id: string; createdAt: Date };
    now?: Date;
  },
): Promise<Date> {
  const { evidence, orderId, gatewayPaymentId, payable } = args;
  const now = args.now ?? new Date();
  const goLive = readGoLive();
  if (goLive.state === "unset") return now;
  // No moment to judge by yet: the gateway's time keeps the row right for the value that replaces a wrong one.
  if (goLive.state === "invalid") return evidence?.at ?? now;
  if (now < goLive.at || payable.createdAt >= goLive.at) return now;
  const signedAt =
    evidence?.kind === "signed_event"
      ? evidence.at
      : await storedCaptureTime(tx, {
          orderId,
          gatewayPaymentId,
          receivedSince: payable.createdAt,
        });
  const takenAt = signedAt ?? evidence?.at;
  if (takenAt && takenAt >= goLive.at) return now;
  if (signedAt) return signedAt;
  await recordSystemEventSafe({
    db: tx,
    category: "PAYMENT",
    severity: "WARN",
    message:
      "CAPTURE_TIME_UNPROVEN: a payment on an order from before the go-live moment was processed after it, and the gateway's capture time is not known; it counts as practice money until a person checks it",
    context: { payableId: payable.id, orderId, gatewayPaymentId },
  });
  return takenAt ?? new Date(goLive.at.getTime() - 1);
}

/** How one confirmation reads the capture: inside the seat's hold or not, and when to judge a sale closing at `closesAt`. */
export type CaptureClock = {
  paidInsideHold: boolean;
  paidAt: (closesAt: Date) => Date;
};

/**
 * Reads the door's evidence once, a stored signed capture event first. A signed time decides both readings. A
 * start time puts the capture inside the hold only while the hold is still live now. On a lapsed hold past its
 * sale close it decides late only a start after both; otherwise the evidence wait decides late, or nothing yet.
 */
export async function captureClock(
  tx: Tx,
  args: {
    evidence: CaptureTimeEvidence | undefined;
    expiresAt: Date | null;
    now: Date;
    orderId: string;
    gatewayPaymentId?: string | null;
    paymentCreatedAt: Date;
  },
): Promise<CaptureClock> {
  const { expiresAt, now } = args;
  let evidence = args.evidence;
  if (evidence?.kind === "payment_started") {
    const signedAt = await storedCaptureTime(tx, {
      ...args,
      receivedSince: args.paymentCreatedAt,
    });
    if (signedAt) evidence = { kind: "signed_event", at: signedAt };
  }
  if (evidence === undefined) {
    return { paidInsideHold: false, paidAt: () => now };
  }
  if (evidence.kind === "signed_event") {
    const at = evidence.at;
    return {
      paidInsideHold: expiresAt !== null && at <= expiresAt,
      paidAt: () => at,
    };
  }
  const { at: started, decidesLate } = evidence;
  const holdLapsed = expiresAt !== null && expiresAt < now;
  return {
    paidInsideHold: expiresAt !== null && !holdLapsed,
    paidAt: (closesAt) => {
      if (!holdLapsed) return started ?? now;
      if (!webinarSaleClosed(closesAt, now)) return now;
      // A capture after both the hold's end and the sale close is late; an in-time one happened by the later of them.
      if (
        started !== undefined &&
        started > expiresAt &&
        webinarSaleClosed(closesAt, started)
      ) {
        return started;
      }
      const inTimeBy = Math.max(expiresAt.getTime(), closesAt.getTime());
      if (
        decidesLate === true &&
        now.getTime() - inTimeBy >= UNPROVEN_CAPTURE_LATE_AFTER_MS
      ) {
        return now;
      }
      throw new CaptureTimeUnknownError(args.orderId);
    },
  };
}
