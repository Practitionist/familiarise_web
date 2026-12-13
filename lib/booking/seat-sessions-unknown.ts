import prisma from "@/lib/prisma";
import { recordSystemEvent } from "@/lib/enterprise/system-events";
import { SeatSessionsUnknownError } from "./class-series";

/** The one ops item for a paid class seat that stores no sessions sold: a person sizes its refund. */
export async function reportSeatSessionsUnknown(seatId: string): Promise<void> {
  const correlationId = `seat-sessions-unknown:${seatId}`;
  const seen = await prisma.systemEvent.findFirst({
    where: { correlationId },
    select: { id: true },
  });
  if (seen) return;
  await recordSystemEvent({
    category: "BOOKING",
    severity: "WARN",
    message: `Class seat ${seatId} stores no sessions sold; its refund needs a person`,
    context: { seatId },
    correlationId,
  });
}

/** Writes the ops item a seat-sessions-unknown refusal promises; any other error is left alone. */
export async function reportSeatSessionsUnknownFrom(
  error: unknown,
): Promise<void> {
  if (error instanceof SeatSessionsUnknownError && error.seatId) {
    await reportSeatSessionsUnknown(error.seatId);
  }
}
