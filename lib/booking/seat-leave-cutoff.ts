import type { Tx } from "@/lib/prisma";
import { findLiveEventSlot } from "@/lib/appointments/live-event-slot";
import { BookingRuleError } from "./booking-rule-error";

/**
 * A learner may leave a webinar until its first live session starts and a
 * class until its last one starts, judged at `at`. The leave's commit judges
 * it under the event's appointment lock at the instant it prices the refund.
 */
export async function startCutoffRefusal(
  kind: "webinar" | "class",
  eventId: string,
  at: Date,
  db?: Pick<Tx, "appointmentOccurrence">,
): Promise<BookingRuleError | null> {
  const slot = await findLiveEventSlot(
    kind === "webinar" ? { webinarId: eventId } : { classId: eventId },
    { order: kind === "webinar" ? "asc" : "desc" },
    db,
  );
  if (!slot || slot.startsAt.getTime() > at.getTime()) return null;
  return new BookingRuleError(
    "EVENT_STARTED",
    kind === "webinar"
      ? "Cannot leave an event that has already started."
      : "Cannot leave a class after its last session has started.",
  );
}
