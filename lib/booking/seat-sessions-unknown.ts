import prisma from "@/lib/prisma";
import { recordSystemEvent } from "@/lib/enterprise/system-events";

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

