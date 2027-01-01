// Which prior mentorship a renewal may anchor to, and when a plan starts.

import { BookingRuleError } from "@/lib/booking/booking-rule-error";
import { PLAN_START_HORIZON_DAYS } from "@/lib/booking/lead-time";
import {
  firstCycleWindow,
  mentorshipPlanEnd,
  type EntitlementPlanShape,
} from "@/lib/booking/entitlement";
import { PaymentError } from "@/lib/payments/core/types";
import type { Tx } from "@/lib/prisma";
import { AppointmentStatus, type Prisma } from "@prisma/client";

const DAY_MS = 86_400_000;

const PLAN_END_SELECT = {
  planEndsAt: true,
  schedulingPeriodStartsAt: true,
  schedulingTimezone: true,
  mentorshipPlan: { select: { durationInMonths: true } },
} satisfies Prisma.MentorshipSelect;

/**
 * The plan's start: the buyer's pick (any time today up to the horizon),
 * never before now, and for a renewal never before the prior plan's end.
 * A pick more than a day old or past the horizon is refused; a renewal may
 * name the prior plan's end however far ahead it is.
 */
export function resolvePlanStart(
  requestedStart: string | undefined,
  priorPlanEnd: Date | null,
  now: Date,
): Date {
  const requested = requestedStart ? new Date(requestedStart) : now;
  const latestMs = Math.max(
    now.getTime() + PLAN_START_HORIZON_DAYS * DAY_MS,
    priorPlanEnd?.getTime() ?? 0,
  );
  if (
    Number.isNaN(requested.getTime()) ||
    requested.getTime() < now.getTime() - DAY_MS ||
    requested.getTime() > latestMs
  ) {
    throw new BookingRuleError(
      "INVALID_PLAN_START",
      `Pick a start date between today and ${PLAN_START_HORIZON_DAYS} days from now.`,
      400,
    );
  }
  return new Date(
    Math.max(requested.getTime(), now.getTime(), priorPlanEnd?.getTime() ?? 0),
  );
}

/**
 * only an active or completed mentorship may be renewed; a PENDING /
 * APPROVED_PENDING_PAYMENT / SCHEDULED request has not run yet and cannot
 * anchor a successor cycle.
 */
export const RENEWABLE_MENTORSHIP_STATUSES: ReadonlySet<AppointmentStatus> =
  new Set([AppointmentStatus.APPROVED, AppointmentStatus.COMPLETED]);

/** The renewable prior plan's end, or null when there is none to anchor to. */
export async function resolvePriorPlanEnd(
  tx: Pick<Tx, "mentorship">,
  renewsMentorshipId: string | undefined,
  learnerProfileId: string,
  planId: string,
): Promise<Date | null> {
  if (!renewsMentorshipId || typeof tx.mentorship?.findUnique !== "function") {
    return null;
  }
  const priorSub = await tx.mentorship.findUnique({
    where: { id: renewsMentorshipId },
    select: {
      ...PLAN_END_SELECT,
      status: true,
      deletedAt: true,
      requestedById: true,
      mentorshipPlanId: true,
    },
  });
  if (
    !priorSub ||
    priorSub?.deletedAt !== null ||
    priorSub.requestedById !== learnerProfileId ||
    priorSub.mentorshipPlanId !== planId ||
    !RENEWABLE_MENTORSHIP_STATUSES.has(priorSub.status)
  ) {
    return null;
  }
  return mentorshipPlanEnd(priorSub);
}

/** A renewal that blocks another: not deleted, and not cancelled, rejected or expired. */
export function isLiveRenewal(child: {
  status: AppointmentStatus;
  deletedAt: Date | null;
}): boolean {
  return (
    child.deletedAt === null &&
    child.status !== AppointmentStatus.CANCELLED &&
    child.status !== AppointmentStatus.REJECTED &&
    child.status !== AppointmentStatus.EXPIRED
  );
}

export async function resolvePriorMentorshipForRenewal(
  tx: Tx,
  renewsMentorshipId: string | undefined,
  learnerProfileId: string,
  planId: string,
  /** The buyer's own renewals this checkout is about to release; they never block it. */
  replacedMentorshipIds: readonly string[] = [],
) {
  if (!renewsMentorshipId) return null;

  const priorMentorship = await tx.mentorship.findUnique({
    where: { id: renewsMentorshipId },
    select: {
      id: true,
      mentorshipPlanId: true,
      requestedById: true,
      status: true,
      ...PLAN_END_SELECT,
      deletedAt: true,
      renewal: {
        select: { id: true, status: true, deletedAt: true },
      },
    },
  });

  if (
    !priorMentorship ||
    priorMentorship?.deletedAt !== null ||
    priorMentorship.requestedById !== learnerProfileId ||
    priorMentorship.mentorshipPlanId !== planId ||
    !RENEWABLE_MENTORSHIP_STATUSES.has(priorMentorship.status)
  ) {
    throw Object.assign(
      new Error(
        "The mentorship being renewed was not found or cannot be renewed.",
      ),
      { httpStatus: 400, code: "INVALID_RENEWAL_SOURCE" },
    );
  }

  if (priorMentorship.renewal) {
    const child = priorMentorship.renewal;
    if (isLiveRenewal(child)) {
      if (replacedMentorshipIds.includes(child.id)) return priorMentorship;
      throw Object.assign(
        new Error("This mentorship has already been renewed."),
        { httpStatus: 409, code: "ALREADY_RENEWED" },
      );
    }
    // Clear unique FK on a dead/cancelled renewal attempt via CAS so a
    // concurrent reactivation cannot lose its renewedFromMentorshipId link.
    const cleared = await tx.mentorship.updateMany({
      where: {
        id: child.id,
        OR: [
          { deletedAt: { not: null } },
          {
            status: {
              in: [
                AppointmentStatus.CANCELLED,
                AppointmentStatus.REJECTED,
                AppointmentStatus.EXPIRED,
              ],
            },
          },
        ],
      },
      data: { renewedFromMentorshipId: null },
    });
    if (cleared.count !== 1) {
      throw Object.assign(
        new PaymentError(
          "This mentorship has already been renewed.",
          "ALREADY_RENEWED",
        ),
        { httpStatus: 409 },
      );
    }
  }

  return priorMentorship;
}

/**
 * The first cycle a mentorship checkout books, in the expert's zone, or null
 * when the request names neither a start nor a plan it renews.
 */
export async function resolveMentorshipCheckoutPeriod(
  tx: Tx,
  input: {
    schedulingPeriodStartsAt: string | undefined;
    renewsMentorshipId: string | undefined;
    learnerProfileId: string;
    plan: EntitlementPlanShape & { id: string };
    schedulingTimezone: string;
    now?: Date;
  },
): Promise<{ startsAt: Date; endsAt: Date } | null> {
  if (!input.schedulingPeriodStartsAt && !input.renewsMentorshipId) {
    return null;
  }
  const priorPlanEnd = await resolvePriorPlanEnd(
    tx,
    input.renewsMentorshipId,
    input.learnerProfileId,
    input.plan.id,
  );
  const effectiveStart = resolvePlanStart(
    input.schedulingPeriodStartsAt,
    priorPlanEnd,
    input.now ?? new Date(),
  );
  const { start, end } = firstCycleWindow(
    input.plan,
    effectiveStart,
    input.schedulingTimezone,
  );
  return { startsAt: start, endsAt: end };
}
