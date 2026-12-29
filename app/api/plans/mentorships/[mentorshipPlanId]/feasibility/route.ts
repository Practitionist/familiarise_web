import * as Sentry from "@sentry/nextjs";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

import { malformedIdResponse } from "@/lib/api/parse";
import { getSession } from "@/lib/auth-server";
import prisma from "@/lib/prisma";
import {
  assessExpertFeasibility,
  laterOpenWeekStarts,
  planRoom,
  purchaseFeasibilityWeeks,
} from "@/lib/booking/feasibility";
import { canViewPlanDetail } from "@/lib/data/plan-viewable";
import { publicProfileFacts } from "@/lib/profiles/public-profile";
import { planBuyBlockedFor } from "@/lib/booking/plan-demand";
import { leadMsFor } from "@/lib/booking/lead-time";
import { BookingRuleError } from "@/lib/booking/booking-rule-error";
import {
  isLiveRenewal,
  resolvePlanStart,
  resolvePriorPlanEnd,
  PLAN_START_HORIZON_DAYS,
} from "@/lib/payments/checkout/renewal";
import { ownPlansAtCheckout } from "@/lib/payments/checkout/mentorship-demand";
import { applyRateLimit, checkoutContextLimiter } from "@/lib/rate-limit";
import { resolveSchedulingTimezone } from "@/lib/scheduling/schedulingTimezone";
import { MAX_MENTORSHIP_SESSIONS_PER_DAY } from "@/utils/scheduling-engine/sessionCaps";

const DAY_MS = 86_400_000;

const QuerySchema = z.object({
  startsAt: z.string().datetime().optional(),
  renewsMentorshipId: z.string().uuid().optional(),
});

/** The start checkout will store for this renewal, by checkout's own rules; null when the viewer cannot renew it. */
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
 * (409 `ROOM_UNCONFIRMED`), and whether it will refuse because they already have
 * the plan (409 `MENTORSHIP_ALREADY_ACTIVE`). Counts only, never times or other
 * buyers' bookings. With `renewsMentorshipId` it also returns the start
 * checkout will store; a mentorship the viewer cannot renew answers exactly like no renewal.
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
    const latestStartMs = now + PLAN_START_HORIZON_DAYS * DAY_MS;
    const question = {
      expertProfileId: plan.expertProfileId,
      zone,
      sessionMinutes: Math.round(plan.sessionDurationInHours * 60),
      sessionsPerWeek: plan.sessionsPerWeek,
      perDayCap: MAX_MENTORSHIP_SESSIONS_PER_DAY,
      notBeforeMs: Math.max(
        startsAtMs,
        now + leadMsFor("allocate", { settled: true }),
      ),
      countBookings: true,
      // The checkout gate's count, so the notice and the refusal agree.
      planDemand: { excludeMentorshipIds: own.mentorshipIds },
    };
    const report = await assessExpertFeasibility(prisma, {
      ...question,
      weeks: purchaseFeasibilityWeeks(plan),
    });

    // Other plans' unplaced sessions are owed from the start asked about, so a later week is offered only once it has room when asked about itself.
    const firstStartWithRoom = async (starts: number[]) => {
      for (const startMs of starts) {
        if (startMs > latestStartMs) return null;
        const alone = await assessExpertFeasibility(prisma, {
          ...question,
          notBeforeMs: startMs,
          weeks: 1,
        });
        if (planRoom(alone, plan.sessionsPerWeek).fits > 0) {
          return new Date(startMs).toISOString();
        }
      }
      return null;
    };
    let laterStarts = query.data.renewsMentorshipId
      ? []
      : laterOpenWeekStarts(report);
    // None of the plan's own weeks has room, so look as far ahead as a plan may start.
    const weeksAhead = Math.ceil((latestStartMs - startsAtMs) / (7 * DAY_MS));
    if (
      !query.data.renewsMentorshipId &&
      planRoom(report, plan.sessionsPerWeek).fits === 0 &&
      weeksAhead > report.weeks.length
    ) {
      laterStarts = laterOpenWeekStarts(
        await assessExpertFeasibility(prisma, {
          ...question,
          weeks: weeksAhead,
        }),
      );
    }
    return NextResponse.json(
      {
        ...planRoom(report, plan.sessionsPerWeek),
        nextStartsAt: await firstStartWithRoom(laterStarts),
        // The checkout's own PLAN_CLIENTS_FULL answer, shown before the buyer pays.
        fullyBooked: await planBuyBlockedFor(
          prisma,
          plan.expertProfileId,
          session.user.id,
        ),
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
