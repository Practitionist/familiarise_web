import type { Prisma } from "@prisma/client";

import { isUniqueViolation } from "@/lib/db/pg-errors";
import type { PrismaLike, Tx } from "@/lib/prisma";

type OccurrenceMeetingKeys = Pick<
  Prisma.MeetingUncheckedCreateInput,
  | "appointmentOccurrenceId"
  | "streamCallId"
  | "organizationId"
  | "endedAt"
  | "endedReason"
  | "attendanceSettledAt"
>;

/** The row a concurrent first insert saved, or the insert's own error when there is none. */
async function winnerOf(
  db: Pick<PrismaLike, "meeting">,
  data: OccurrenceMeetingKeys,
  error: unknown,
) {
  const existing = await db.meeting.findUnique({
    where: { appointmentOccurrenceId: data.appointmentOccurrenceId },
  });
  if (!existing) throw error;
  return { meeting: existing, created: false };
}

/**
 * Inserts the occurrence's Meeting row by scalar keys outside a transaction,
 * or returns the row a concurrent first insert saved.
 */
export async function findOrCreateOccurrenceMeeting(
  db: Pick<PrismaLike, "meeting">,
  data: OccurrenceMeetingKeys,
) {
  try {
    const meeting = await db.meeting.create({
      data: { ...data, platform: "STREAM" },
    });
    return { meeting, created: true };
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    return winnerOf(db, data, error);
  }
}

/** The same inside a transaction: the insert runs in a savepoint, so a lost race leaves `tx` usable. */
export async function findOrCreateOccurrenceMeetingTx(
  tx: Tx,
  data: OccurrenceMeetingKeys,
) {
  await tx.$executeRaw`SAVEPOINT sp_occurrence_meeting`;
  try {
    const meeting = await tx.meeting.create({
      data: { ...data, platform: "STREAM" },
    });
    await tx.$executeRaw`RELEASE SAVEPOINT sp_occurrence_meeting`;
    return { meeting, created: true };
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    await tx.$executeRaw`ROLLBACK TO SAVEPOINT sp_occurrence_meeting`;
    return winnerOf(tx, data, error);
  }
}
