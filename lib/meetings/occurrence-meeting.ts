import type { Prisma } from "@prisma/client";

import { isUniqueViolation } from "@/lib/db/pg-errors";
import type { PrismaLike } from "@/lib/prisma";

/**
 * Inserts the occurrence's Meeting row by scalar keys, or returns the row a
 * concurrent first insert saved (inside a transaction that conflict aborts it, so it throws).
 */
export async function findOrCreateOccurrenceMeeting(
  db: Pick<PrismaLike, "meeting">,
  data: Pick<
    Prisma.MeetingUncheckedCreateInput,
    | "appointmentOccurrenceId"
    | "streamCallId"
    | "organizationId"
    | "endedAt"
    | "endedReason"
    | "attendanceSettledAt"
  >,
) {
  try {
    const meeting = await db.meeting.create({
      data: { ...data, platform: "STREAM" },
    });
    return { meeting, created: true };
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    const existing = await db.meeting.findUnique({
      where: { appointmentOccurrenceId: data.appointmentOccurrenceId },
    });
    if (!existing) throw error;
    return { meeting: existing, created: false };
  }
}
