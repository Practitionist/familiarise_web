/**
 * A renewal starts when the plan it renews ends. Whatever moves that end later calls this in the same transaction,
 * after its write of the old plan: old plan first, renewal second, the order checkout takes them in too.
 */
import type { Prisma } from "@prisma/client";
import type { Tx } from "@/lib/prisma";
import { firstCycleWindow, soldPlanEndFrom } from "./entitlement";

const PLACED = {
  deletedAt: null,
  completionStatus: { not: "CANCELLED" },
} satisfies Prisma.AppointmentOccurrenceWhereInput;

/**
 * Moves the plan's renewal to start at `planEnd`, and answers whether it did. One with a session that has a time,
 * or paid and already begun, keeps its dates: those are promised.
 */
export async function moveRenewalToPlanEnd(
  tx: Pick<Tx, "mentorship">,
  args: { mentorshipId: string; planEnd: Date; now: Date },
): Promise<boolean> {
  const { planEnd, now } = args;
  const movable = {
    renewedFromMentorshipId: args.mentorshipId,
    deletedAt: null,
    status: "PENDING",
    schedulingPeriodStartsAt: { lt: planEnd },
    AND: [
      {
        OR: [
          { appointment: null },
          { appointment: { occurrences: { none: PLACED } } },
        ],
      },
      {
        OR: [
          { schedulingPeriodStartsAt: { gt: now } },
          { appointment: null },
          {
            appointment: { payments: { none: { paymentStatus: "SUCCEEDED" } } },
          },
        ],
      },
    ],
  } satisfies Prisma.MentorshipWhereInput;
  const renewal = await tx.mentorship.findFirst({
    relationLoadStrategy: "join",
    where: movable,
    select: {
      id: true,
      sessionsPerWeek: true,
      sessionsTotal: true,
      planEndsAt: true,
      schedulingPeriodStartsAt: true,
      schedulingTimezone: true,
      mentorshipPlan: {
        select: {
          sessionsPerWeek: true,
          totalSessions: true,
          durationInMonths: true,
          durationInWeeks: true,
        },
      },
    },
  });
  if (!renewal) return false;
  const { start, end } = firstCycleWindow(
    renewal.mentorshipPlan,
    planEnd,
    renewal.schedulingTimezone,
  );
  const { count } = await tx.mentorship.updateMany({
    where: {
      ...movable,
      id: renewal.id,
      schedulingPeriodStartsAt: renewal.schedulingPeriodStartsAt,
    },
    data: {
      schedulingPeriodStartsAt: start,
      schedulingPeriodEndsAt: end,
      planEndsAt: soldPlanEndFrom(renewal, start),
    },
  });
  return count === 1;
}
