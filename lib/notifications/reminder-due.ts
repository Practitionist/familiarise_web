import { NOT_DRAFT_EVENT } from "@/utils/scheduling-engine/occupancyPolicy";
import prisma, { type Tx } from "@/lib/prisma";
import { reminderRefSession } from "./reminder-key";

/** Why a reminder for a start that is no longer the session's is dropped instead of sent. */
export const REMINDER_SUPERSEDED = "policy:reminder_superseded";

/** The session still starts at that second and is still scheduled; read on the caller's transaction. */
export async function reminderStillDue(
  db: Pick<Tx, "appointmentOccurrence">,
  occurrenceId: string,
  startsAtSeconds: number,
): Promise<boolean> {
  const row = await db.appointmentOccurrence.findFirst({
    where: {
      id: occurrenceId,
      isTentative: false,
      completionStatus: "SCHEDULED",
      appointment: NOT_DRAFT_EVENT,
      startsAt: {
        gte: new Date(startsAtSeconds * 1000),
        lt: new Date((startsAtSeconds + 1) * 1000),
      },
    },
    select: { id: true },
  });
  return row !== null;
}

/** True when `ref` is a reminder's and its session has moved, been cancelled or gone; false for any other ref. */
export async function reminderSuperseded(
  ref: string | null | undefined,
): Promise<boolean> {
  const session = reminderRefSession(ref);
  return (
    session !== null &&
    !(await reminderStillDue(
      prisma,
      session.occurrenceId,
      session.startsAtSeconds,
    ))
  );
}
