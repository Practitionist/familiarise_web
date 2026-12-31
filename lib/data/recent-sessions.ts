import type { Prisma } from "@prisma/client";

const WINDOW_DAYS = 30;

/**
 * The sessions "Most active" counts for a program, on the Explore rows and in
 * the lists alike: put on the calendar in the last 30 days and still standing.
 * `/how-we-rank` states this rule to buyers.
 */
export function recentSessionWhere(now = new Date()) {
  const since = new Date(now);
  since.setDate(since.getDate() - WINDOW_DAYS);
  return {
    deletedAt: null,
    createdAt: { gte: since },
    completionStatus: { notIn: ["CANCELLED", "RESCHEDULED"] },
  } satisfies Prisma.AppointmentOccurrenceWhereInput;
}
