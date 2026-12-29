import type { Db } from "@/lib/prisma";
import { oneToOneRecordingOf } from "./one-to-one-bookings";

/**
 * Longest a write that began before an erasure can still publish. A Supabase signed upload URL
 * lives two hours; the third covers a body still arriving on it, and outlasts an R2 upload URL
 * (one hour) and a recording copy (12 minutes).
 */
export const LATE_WRITE_WINDOW_MS = 3 * 60 * 60 * 1000;

/**
 * When a listing that finds nothing proves the person's files gone: the window after the erasure,
 * or after the latest 1:1 recording it removed, since a copy of that one may have been running.
 * `stagedAt` stands in for the erasure once the account row is gone; without it the window never ends.
 */
export async function storedFilesConfirmableAt(
  db: Pick<Db, "user" | "recording">,
  userId: string,
  stagedAt?: Date,
): Promise<Date> {
  const user = await db.user.findUnique({
    where: { id: userId },
    select: { erasedAt: true },
  });
  const lastRemoved = await db.recording.findFirst({
    where: {
      ...oneToOneRecordingOf({ id: userId }),
      removedAt: { not: null },
    },
    orderBy: { removedAt: "desc" },
    select: { removedAt: true },
  });
  const lastWriterStopped = Math.max(
    (user?.erasedAt ?? stagedAt)?.getTime() ?? Date.now(),
    lastRemoved?.removedAt?.getTime() ?? 0,
  );
  return new Date(lastWriterStopped + LATE_WRITE_WINDOW_MS);
}
