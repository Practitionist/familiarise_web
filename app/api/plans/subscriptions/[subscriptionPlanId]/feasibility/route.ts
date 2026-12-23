import * as Sentry from "@sentry/nextjs";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

import { malformedIdResponse } from "@/lib/api/parse";
import { getSession } from "@/lib/auth-server";
import prisma from "@/lib/prisma";
import {
  assessExpertFeasibility,
  buyerFeasibilityNotice,
  firstWeekPlaceable,
  PLAN_FEASIBILITY_WEEKS,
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
} from "@/lib/payments/checkout/renewal";
import { ownPlansAtCheckout } from "@/lib/payments/checkout/subscription-demand";
import { applyRateLimit, checkoutContextLimiter } from "@/lib/rate-limit";
import { resolveSchedulingTimezone } from "@/lib/scheduling/schedulingTimezone";
import { MAX_SUBSCRIPTION_SESSIONS_PER_DAY } from "@/utils/scheduling-engine/sessionCaps";

const QuerySchema = z.object({
  startsAt: z.string().datetime().optional(),
  renewsSubscriptionId: z.string().uuid().optional(),
});

/** The start checkout will store for this renewal, by checkout's own rules; null when the viewer cannot renew it. */
async function renewalStartFor(
  userId: string,
  planId: string,
  query: z.infer<typeof QuerySchema>,
  now: Date,
): Promise<string | null> {
  if (!query.renewsSubscriptionId) return null;
  const learner = await prisma.learnerProfile.findUnique({
    where: { userId },
    select: { id: true },
  });
  if (!learner) return null;
  const priorPlanEnd = await resolvePriorPlanEnd(
    prisma,
    query.renewsSubscriptionId,
    learner.id,
    planId,
  );
  if (!priorPlanEnd) return null;
  // Checkout refuses a subscription already renewed, so it shows no start either.
  const source = await prisma.mentorship.findUnique({
    where: { id: query.renewsSubscriptionId },
    select: { renewal: { select: { status: true, deletedAt: true } } },
  });
  if (source?.renewal && isLiveRenewal(source.renewal)) return null;
  try {
    return resolvePlanStart(query.startsAt, priorPlanEnd, now).toISOString();
  } catch (error) {
    if (error instanceof BookingRuleError) return null;
    throw error;
  }
}

/**
 * GET /api/plans/subscriptions/[subscriptionPlanId]/feasibility
 *
 * What a buyer is told at checkout about the expert's room for this plan over
 * its first weeks, counting today's bookings and other sold plans' unplaced
 * sessions, never the viewer's own hold or purchase of this plan: a notice when
 * some week can't hold the cadence, and whether checkout will refuse because
 * they already have the plan (409 `SUBSCRIPTION_ALREADY_ACTIVE`) or the first
 * week holds nothing (409 `NOT_PLACEABLE`). Counts only, never times or other
 * buyers' bookings. With `renewsSubscriptionId` it also returns the start
 * checkout will store; a subscription the viewer cannot renew answers exactly like no renewal.
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ subscriptionPlanId: string }> },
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
    const { subscriptionPlanId } = await params;
    const malformed = malformedIdResponse(subscriptionPlanId);
    if (malformed) return malformed;
    const plan = await prisma.mentorshipPlan.findUnique({
      where: { id: subscriptionPlanId },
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
    const renewalStartsAt = await renewalStartFor(
      session.user.id,
      subscriptionPlanId,
      query.data,
      new Date(now),
    );
    // A renewal is judged from its own start, with the plan it renews left out of the demand, as checkout judges it.
    const requestedStartMs = query.data.startsAt
      ? Date.parse(query.data.startsAt)
      : now;
    const startsAtMs = renewalStartsAt
      ? Date.parse(renewalStartsAt)
      : requestedStartMs;
    const zone = resolveSchedulingTimezone(plan.expertProfile?.user?.timezone);
    const own = await ownPlansAtCheckout(prisma, {
      userId: session.user.id,
      planId: subscriptionPlanId,
      renewsSubscriptionId: query.data.renewsSubscriptionId,
    });
    const report = await assessExpertFeasibility(prisma, {
      expertProfileId: plan.expertProfileId,
      zone,
      sessionMinutes: Math.round(plan.sessionDurationInHours * 60),
      sessionsPerWeek: plan.sessionsPerWeek,
      perDayCap: MAX_SUBSCRIPTION_SESSIONS_PER_DAY,
      notBeforeMs: Math.max(
        startsAtMs,
        now + leadMsFor("allocate", { settled: true }),
      ),
      // Weeks after a short plan ends are not the buyer's, so they never count.
      weeks: Math.min(
        PLAN_FEASIBILITY_WEEKS,
        plan.durationInWeeks ?? PLAN_FEASIBILITY_WEEKS,
      ),
      countBookings: true,
      // The checkout gate's count, so the notice and the refusal agree.
      planDemand: { excludeSubscriptionIds: own.subscriptionIds },
    });

    return NextResponse.json(
      {
        verdict: report.verdict,
        firstWeekPlaceable: firstWeekPlaceable(report),
        sessionsPerWeek: plan.sessionsPerWeek,
        notice: buyerFeasibilityNotice(report, plan.sessionsPerWeek),
        // The checkout's own PLAN_CLIENTS_FULL answer, shown before the buyer pays.
        fullyBooked: await planBuyBlockedFor(
          prisma,
          plan.expertProfileId,
          session.user.id,
        ),
        // The checkout's own SUBSCRIPTION_ALREADY_ACTIVE sentence for a plan they paid for.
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
