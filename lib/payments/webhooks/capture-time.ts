import type { Tx } from "@/lib/prisma";
import { webinarSaleClosed } from "@/lib/booking/webinar-sale";
import { signedCaptureEventTime } from "@/schemas/webhooks/razorpay";
import { CaptureLockBusyError } from "@/lib/payments/webhooks/capture-lock";

/** With no signed capture event stored this long after the payment started, the reconcile pass treats the capture as after the sale close. */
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
      /** The reconcile pass: past {@link UNPROVEN_CAPTURE_LATE_AFTER_MS} with no signed event stored, the capture is late. */
      decideLateAfterGrace?: boolean;
    };

/** The capture time decides this confirmation and no evidence proves it yet; the transaction wrote nothing. */
export class CaptureTimeUnknownError extends Error {
  constructor(readonly orderId: string) {
    super(`The capture time of order ${orderId} is not proven yet`);
    this.name = "CaptureTimeUnknownError";
  }
}

/** The capture is not decided yet and nothing was written: every door answers pending and a later pass decides it. */
export function isCaptureDeferred(
  error: unknown,
): error is CaptureLockBusyError | CaptureTimeUnknownError {
  return (
    error instanceof CaptureLockBusyError ||
    error instanceof CaptureTimeUnknownError
  );
}

/** Whether the capture fell inside a hold ending at `expiresAt`; a start time counts, as one reading of the capture. */
export function captureInsideHold(
  evidence: CaptureTimeEvidence | undefined,
  expiresAt: Date | null,
): boolean {
  return (
    expiresAt !== null && evidence?.at !== undefined && evidence.at <= expiresAt
  );
}

/** The earliest time a signed `payment.captured` or `order.paid` for this payment stored in the inbox carries. */
async function storedCaptureTime(
  tx: Tx,
  ids: { orderId: string; gatewayPaymentId?: string | null },
): Promise<Date | undefined> {
  const prefixes = [
    ...(ids.gatewayPaymentId
      ? [
          `payment.captured:${ids.gatewayPaymentId}:`,
          `order.paid:${ids.gatewayPaymentId}:`,
        ]
      : []),
    `order.paid:${ids.orderId}:`,
  ];
  const rows = await tx.webhookEvent.findMany({
    where: {
      provider: "razorpay",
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
 * When the gateway took the money, read against a sale closing at `closesAt`. A door with only the payment's
 * start decides from it unless a lapsed hold's start and `now` fall either side of the close; then a stored
 * signed capture event decides, or the reconcile pass after its grace, or nothing yet.
 */
export function capturePaidAt(
  tx: Tx,
  args: {
    evidence: CaptureTimeEvidence | undefined;
    holdLapsed: boolean;
    now: Date;
    orderId: string;
    gatewayPaymentId?: string | null;
  },
): (closesAt: Date) => Promise<Date> {
  return async (closesAt) => {
    const { evidence, now } = args;
    if (evidence === undefined) return now;
    if (evidence.kind === "signed_event") return evidence.at;
    const started = evidence.at;
    const sensitive =
      args.holdLapsed &&
      webinarSaleClosed(closesAt, now) &&
      (started === undefined || !webinarSaleClosed(closesAt, started));
    if (!sensitive) return started ?? now;
    const signed = await storedCaptureTime(tx, args);
    if (signed) return signed;
    if (
      evidence.decideLateAfterGrace &&
      started !== undefined &&
      now.getTime() - started.getTime() >= UNPROVEN_CAPTURE_LATE_AFTER_MS
    ) {
      return now;
    }
    throw new CaptureTimeUnknownError(args.orderId);
  };
}
