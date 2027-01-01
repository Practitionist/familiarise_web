import * as Sentry from "@sentry/nextjs";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

import { malformedIdResponse } from "@/lib/api/parse";
import { getSession } from "@/lib/auth-server";
import prisma from "@/lib/prisma";
import { canViewPlanDetail } from "@/lib/data/plan-viewable";
import { publicProfileFacts } from "@/lib/profiles/public-profile";
import { planBuyBlockedFor } from "@/lib/booking/plan-demand";
import { judgePlanStart } from "@/lib/booking/plan-start";
import { tellExpertNoFreeTime } from "@/lib/booking/no-free-time-notice";
import { BookingRuleError } from "@/lib/booking/booking-rule-error";
import {
  isLiveRenewal,
  resolvePlanStart,
  resolvePriorPlanEnd,
} from "@/lib/payments/checkout/renewal";
import { noFreeTimeNotice } from "@/schemas/plan-feasibility";
import { ownPlansAtCheckout } from "@/lib/payments/checkout/mentorship-demand";
import { applyRateLimit, checkoutContextLimiter } from "@/lib/rate-limit";
import { resolveSchedulingTimezone } from "@/lib/scheduling/schedulingTimezone";

const QuerySchema = z.object({
  startsAt: z.string().datetime().optional(),
  renewsMentorshipId: z.string().uuid().optional(),
});

/** This renewal's own start, by checkout's rules; null when the viewer cannot renew it. */
async function renewalStartFor(
  userId: string,
  planId: string,
  query: z.infer<typeof QuerySchema>,
  now: Date,
  /** The viewer's own unpaid plans of this offering, which checkout resumes or replaces. */
  unpaidIds: readonly string[],
): Promise<string | null> {
  if (!query.renewsMentorshipId) return null;
  const learner = await prisma.learnerProfile.findUnique({
    where: { userId },
    select: { id: true },
  });
  if (!learner) return null;
  const priorPlanEnd = await resolvePriorPlanEnd(
    prisma,
    query.renewsMentorshipId,
    learner.id,
    planId,
  );
  if (!priorPlanEnd) return null;
  // Checkout refuses a mentorship already renewed, so it shows no start either.
  const source = await prisma.mentorship.findUnique({
    where: { id: query.renewsMentorshipId },
    select: {
      renewal: { select: { id: true, status: true, deletedAt: true } },
    },
  });
  const renewal = source?.renewal;
  if (renewal && isLiveRenewal(renewal) && !unpaidIds.includes(renewal.id)) {
    return null;
  }
  try {
    return resolvePlanStart(query.startsAt, priorPlanEnd, now).toISOString();
  } catch (error) {
    if (error instanceof BookingRuleError) return null;
    throw error;
  }
}

/**
 * GET /api/plans/mentorships/[mentorshipPlanId]/feasibility
 *
 * What a buyer is told at checkout about the expert's room for this plan over
 * its first weeks, counting today's bookings and other sold plans' unplaced
 * sessions, never the viewer's own hold or purchase of this plan: how many of
 * those weeks' sessions fit, which checkout asks them to accept when not all do
 * (409 `ROOM_UNCONFIRMED`), the start the plan gets when the first week asked for
 * has no free time (409 `PLAN_START_MOVED`; the counts are then from it), the
 * sentence that refuses the sale when no start in reach has any (409
 * `EXPERT_NO_FREE_TIME`), and whether it will refuse because they already have
 * the plan (409 `MENTORSHIP_ALREADY_ACTIVE`). Counts only, never times or other
 * buyers' bookings. With `renewsMentorshipId` it also returns the renewal's own
 * start; a mentorship the viewer cannot renew answers exactly like no renewal.
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ mentorshipPlanId: string }> },
) {
  const session = await getSession();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const rl = await applyRateLimit(checkoutContextLimiter, session.user.id);
  if (rl) return rl;

  const query = QuerySchema.safeParse(
    Object.fromEntries(request.nextUrl.searchParams),
  );
  if (!query.success) {
    return NextResponse.json(
      { error: "Invalid feasibility query" },
      { status: 400 },
    );
  }

  try {
    const { mentorshipPlanId } = await params;
    const malformed = malformedIdResponse(mentorshipPlanId);
    if (malformed) return malformed;
    const plan = await prisma.mentorshipPlan.findUnique({
      where: { id: mentorshipPlanId },
      select: {
        status: true,
        visibility: true,
        organizationId: true,
        archivedAt: true,
        expertProfileId: true,
        sessionsPerWeek: true,
        sessionDurationInHours: true,
        durationInMonths: true,
        durationInWeeks: true,
        expertProfile: {
          select: {
            ...publicProfileFacts,
            user: { select: { timezone: true } },
          },
        },
      },
    });
    // The by-id plan read's rule: a plan its reader may not open is not found here either.
    if (!plan || !(await canViewPlanDetail(plan, session))) {
      return NextResponse.json({ error: "Plan not found" }, { status: 404 });
    }

    const now = Date.now();
    const own = await ownPlansAtCheckout(prisma, {
      userId: session.user.id,
      planId: mentorshipPlanId,
      renewsMentorshipId: query.data.renewsMentorshipId,
    });
    const renewalStartsAt = await renewalStartFor(
      session.user.id,
      mentorshipPlanId,
      query.data,
      new Date(now),
      own.unpaidIds,
    );
    // A renewal is judged from its own start, with the plan it renews left out of the demand, as checkout judges it.
    const requestedStartMs = query.data.startsAt
      ? Date.parse(query.data.startsAt)
      : now;
    const startsAtMs = renewalStartsAt
      ? Date.parse(renewalStartsAt)
      : requestedStartMs;
    const zone = resolveSchedulingTimezone(plan.expertProfile?.user?.timezone);
    const startMs = Math.max(startsAtMs, now);
    const { movedToMs, noFreeTime, room } = await judgePlanStart(
      prisma,
      {
        expertProfileId: plan.expertProfileId,
        zone,
        plan,
        startMs,
        isRenewal: renewalStartsAt !== null,
        // The checkout gate's count, so the notice and the refusal agree.
        excludeMentorshipIds: own.mentorshipIds,
      },
      new Date(now),
    );
    // The checkout's own PLAN_CLIENTS_FULL answer, shown before the buyer pays.
    const fullyBooked = await planBuyBlockedFor(
      prisma,
      plan.expertProfileId,
      session.user.id,
    );
    if (noFreeTime === "AT_ALL" && !fullyBooked && !own.alreadyHeld) {
      await tellExpertNoFreeTime(mentorshipPlanId, {
        id: session.user.id,
        role: session.user.role,
      });
    }
    return NextResponse.json(
      {
        ...room,
        nextStartsAt:
          movedToMs === null ? null : new Date(movedToMs).toISOString(),
        // The checkout's own EXPERT_NO_FREE_TIME sentence; a renewal checkout refuses anyway has no weeks to judge.
        noFreeTime:
          noFreeTime && (renewalStartsAt || !query.data.renewsMentorshipId)
            ? noFreeTimeNotice(noFreeTime, {
                startMs,
                zone,
                isRenewal: renewalStartsAt !== null,
              })
            : null,
        fullyBooked,
        // The checkout's own MENTORSHIP_ALREADY_ACTIVE sentence for a plan they paid for.
        alreadyHeld: own.alreadyHeld,
        // The zone checkout cuts the first cycle in, so the buyer sees the same dates.
        zone,
        renewalStartsAt,
      },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  } catch (error) {
    Sentry.captureException(error, { tags: { subsystem: "plan-feasibility" } });
    return NextResponse.json(
      { error: "Couldn't check this expert's availability" },
      { status: 500 },
    );
  }
}
