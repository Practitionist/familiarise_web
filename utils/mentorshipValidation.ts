import type { PrismaLike } from "@/lib/prisma";
import {
  lastInstantBefore,
  soldSessionMinutes,
  soldTermsOf,
  mentorshipEntitlement,
} from "@/lib/booking/entitlement";
import { ScheduleCalculationService } from "@/utils/scheduling-engine/ScheduleCalculationService";
import { SCHEDULING_INTERVAL_MS } from "@/lib/appointments/occurrences";
import { isReleasedForReschedule } from "@/utils/scheduling-engine/types";
import { OPEN_MOVE_READ } from "@/lib/booking/open-move";
import { withMovingSessionsGivenUp } from "@/lib/appointments/open-move";

interface MentorshipValidationResult {
  isValid: boolean;
  errors: string[];
  warnings: string[];
  /** Whole sessions the proposal places in the current cycle. */
  cycleCalls: number;
  /** Sessions the current cycle still has room for. */
  cycleCap: number;
  totalCallsScheduled: number;
  maxTotalCalls: number;
  /** The current cycle's half-open window, clamped to the plan end. */
  mentorshipPeriod: {
    start: Date;
    end: Date;
  };
}

/**
 * Server-side mentorship rules for a proposed set of 30-minute atoms: every
 * atom inside the current cycle's half-open window, no more whole sessions
 * than the cycle's `nextBatch`, and never past the frozen entitlement. The
 * rolling cycle is the only weekly counter.
 */
export class MentorshipValidationService {
  constructor(private readonly prisma: PrismaLike) {}

  async validateMentorshipSlots(
    mentorshipId: string,
    proposedSlots: string[],
    excludeAppointmentIds: string[] = [],
    excludeOccurrenceIds: string[] = [],
  ): Promise<MentorshipValidationResult> {
    const mentorship = await this.prisma.mentorship.findUnique({
      where: { id: mentorshipId },
      include: {
        mentorshipPlan: true,
        appointment: {
          select: {
            id: true,
            occurrences: {
              select: {
                id: true,
                startsAt: true,
                endsAt: true,
                completionStatus: true,
                isTentative: true,
                deletedAt: true,
              },
            },
            rescheduleRequests: OPEN_MOVE_READ,
          },
        },
      },
    });

    if (!mentorship) {
      throw new Error("Mentorship not found");
    }

    const schedulingTimezone =
      mentorship.schedulingTimezone ??
      ScheduleCalculationService.DEFAULT_SCHEDULING_TIMEZONE;
    const proposedSlotDates = proposedSlots.map((slot) => new Date(slot));

    // The rows being replaced do not hold their cycle places. A
    // session on the move holds none anyway and stays: it is what tells the
    // entitlement a reschedule is open, so the cycle anchors as the allocator's.
    const excludedOccurrences = new Set(excludeOccurrenceIds);
    const wrapper = mentorship.appointment
      ? withMovingSessionsGivenUp(mentorship.appointment)
      : null;
    const keptOccurrences =
      wrapper && !excludeAppointmentIds.includes(wrapper.id)
        ? wrapper.occurrences.filter(
            (o) => !excludedOccurrences.has(o.id) || isReleasedForReschedule(o),
          )
        : [];
    const entitlement = mentorshipEntitlement({
      ...soldTermsOf(mentorship),
      occurrences: keptOccurrences,
      schedulingPeriodStartsAt: mentorship.schedulingPeriodStartsAt,
      schedulingTimezone,
      planEndsAt: mentorship.planEndsAt,
    });
    const { windowStart, windowEnd, nextBatch } = entitlement.cycle;

    const cycleCalls = countWholeCalls(
      proposedSlotDates,
      soldSessionMinutes(mentorship) / 60,
    );

    const result: MentorshipValidationResult = {
      isValid: true,
      errors: [],
      warnings: [],
      cycleCalls,
      cycleCap: nextBatch,
      // The entitlement's own count, so a session it asks to replace fits.
      totalCallsScheduled: entitlement.held + cycleCalls,
      maxTotalCalls: entitlement.total,
      mentorshipPeriod: { start: windowStart, end: windowEnd },
    };

    for (const slot of proposedSlotDates) {
      const slotEnd = new Date(slot.getTime() + SCHEDULING_INTERVAL_MS);
      if (slot < windowStart || slotEnd > windowEnd) {
        result.isValid = false;
        result.errors.push(
          `[OUTSIDE_PLAN_WEEK] Slot ${slot.toISOString()} is outside the open plan week (${windowStart.toISOString()} - ${lastInstantBefore(windowEnd).toISOString()})`,
        );
      }
    }

    if (cycleCalls > nextBatch) {
      result.isValid = false;
      result.errors.push(
        `[PLAN_WEEK_FULL] This plan week has room for ${nextBatch} more session${nextBatch === 1 ? "" : "s"}, but ${cycleCalls} were picked.`,
      );
    }

    if (result.totalCallsScheduled > result.maxTotalCalls) {
      result.isValid = false;
      result.errors.push(
        `[PLAN_TOTAL_REACHED] Total calls (${result.totalCallsScheduled}) exceed mentorship limit (${result.maxTotalCalls})`,
      );
    }

    return result;
  }
}

/**
 * Whole sessions in a set of atoms: consecutive atoms (1 s tolerance) group
 * into runs and each run yields floor(run / atomsPerCall) calls, so an
 * overnight call crossing midnight still counts once.
 */
function countWholeCalls(
  slotDates: Date[],
  sessionDurationInHours: number,
): number {
  const slotsPerCall = Math.ceil(sessionDurationInHours / 0.5);
  if (slotDates.length < slotsPerCall) return 0;
  const TOLERANCE_MS = 1000;
  const sorted = [...slotDates].sort((a, b) => a.getTime() - b.getTime());
  let calls = 0;
  let runLength = 1;
  for (let i = 1; i < sorted.length; i++) {
    const prevEnd = sorted[i - 1].getTime() + SCHEDULING_INTERVAL_MS;
    if (Math.abs(sorted[i].getTime() - prevEnd) <= TOLERANCE_MS) {
      runLength += 1;
    } else {
      calls += Math.floor(runLength / slotsPerCall);
      runLength = 1;
    }
  }
  return calls + Math.floor(runLength / slotsPerCall);
}
