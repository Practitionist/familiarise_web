/**
 * A renewal starts when the plan it renews ends. Whatever moves that end later calls this in the same transaction,
 * after its write of the old plan: old plan first, renewal second, the order checkout takes them in too.
 */
import type { Prisma } from "@prisma/client";
import type { Tx } from "@/lib/prisma";
import {
  firstCycleWindow,
  mentorshipPlanEnd,
  soldPlanEndFrom,
} from "./entitlement";
import { LIVE_MENTORSHIP_STATUSES } from "./transitions";

const CAS_ATTEMPTS = 3;
const PLACED = {
  deletedAt: null,
  completionStatus: { not: "CANCELLED" },
} satisfies Prisma.AppointmentOccurrenceWhereInput;

/** What a plan's later end did to its renewal. */
export type RenewalShift =
  | { kind: "moved"; startsAt: Date }
  /** Its sessions keep their times, so its end moves instead and no week is lost. */
  | { kind: "extended"; endsAt: Date };

/**
 * Takes the plan's renewal along when the plan's end moved from `from` to `to`. With no session set, its whole window
 * moves. Otherwise the two plans overlap, and its end moves later by the overlap this added, which its own
 * renewal follows in turn. Null when it has no renewal, or one that starts late enough anyway.
 */
export async function followPlanEnd(
  tx: Pick<Tx, "mentorship">,
  plan: { mentorshipId: string; from: Date; to: Date },
): Promise<RenewalShift | null> {
  const { from, to } = plan;
  for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt += 1) {
    const renewal = await tx.mentorship.findFirst({
      relationLoadStrategy: "join",
      where: {
        renewedFromMentorshipId: plan.mentorshipId,
        deletedAt: null,
        status: { in: LIVE_MENTORSHIP_STATUSES },
      },
      select: {
        id: true,
        status: true,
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
        appointment: {
          select: {
            occurrences: { where: PLACED, take: 1, select: { id: true } },
          },
        },
      },
    });
    if (!renewal) return null;
    const startsAt = renewal.schedulingPeriodStartsAt;
    const overlapWith = (end: Date) =>
      Math.max(0, end.getTime() - startsAt.getTime());
    const addedMs = overlapWith(to) - overlapWith(from);
    if (addedMs <= 0) return null;

    const unplaced =
      renewal.status === "PENDING" &&
      (renewal.appointment?.occurrences ?? []).length === 0;
    if (unplaced) {
      const { start, end } = firstCycleWindow(
        renewal.mentorshipPlan,
        to,
        renewal.schedulingTimezone,
      );
      const { count } = await tx.mentorship.updateMany({
        where: {
          id: renewal.id,
          status: "PENDING",
          schedulingPeriodStartsAt: startsAt,
          OR: [
            { appointment: null },
            { appointment: { occurrences: { none: PLACED } } },
          ],
        },
        data: {
          schedulingPeriodStartsAt: start,
          schedulingPeriodEndsAt: end,
          planEndsAt: soldPlanEndFrom(renewal, start),
        },
      });
      if (count === 1) return { kind: "moved", startsAt: start };
      continue;
    }

    const soldEnd = mentorshipPlanEnd(renewal);
    const endsAt = new Date(soldEnd.getTime() + addedMs);
    const { count } = await tx.mentorship.updateMany({
      where: {
        id: renewal.id,
        status: { in: LIVE_MENTORSHIP_STATUSES },
        planEndsAt: renewal.planEndsAt,
      },
      data: { planEndsAt: endsAt },
    });
    if (count === 1) {
      await followPlanEnd(tx, {
        mentorshipId: renewal.id,
        from: soldEnd,
        to: endsAt,
      });
      return { kind: "extended", endsAt };
    }
  }
  // Rolls the old plan's later end back with it; the caller's retry reads both again.
  throw new Error(
    `The renewal of mentorship ${plan.mentorshipId} moved under its plan's later end`,
  );
}
