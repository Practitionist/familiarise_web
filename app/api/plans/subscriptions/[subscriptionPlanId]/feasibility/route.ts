import * as Sentry from "@sentry/nextjs";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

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
import { resolveSubscriptionCheckoutPeriod } from "@/lib/payments/checkout/renewal";
import { applyRateLimit, checkoutContextLimiter } from "@/lib/rate-limit";
import { resolveSchedulingTimezone } from "@/lib/scheduling/schedulingTimezone";
import { MAX_SUBSCRIPTION_SESSIONS_PER_DAY } from "@/utils/scheduling-engine/sessionCaps";

const QuerySchema = z.object({
  startsAt: z.string().datetime().optional(),
  renewsSubscriptionId: z.string().uuid().optional(),
});

/**
 * GET /api/plans/subscriptions/[subscriptionPlanId]/feasibility
 *
 * What a buyer is told at checkout about the expert's room for this plan over
 * its first weeks, counting today's bookings and other sold plans' unplaced
 * sessions: a notice when some week can't hold the cadence, and whether
 * checkout will refuse because the first week holds nothing (409
 * `NOT_PLACEABLE` at the checkout itself). Counts only, never times or other
 * buyers' bookings. With `renewsSubscriptionId` it also returns the start
 * checkout will store; a renewal id the viewer doesn't own answers exactly like no renewal.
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
    const plan = await prisma.mentorshipPlan.findUnique({
      where: { id: subscriptionPlanId },
      select: {
        status: true,
        visibility: true,
        organizationId: true,
        archivedAt: true,
        expertProfileId: true,
        sessionsPerWeek: true,
        durationInMonths: true,
        sessionDurationInHours: true,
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
    const startsAtMs = query.data.startsAt
      ? Date.parse(query.data.startsAt)
      : now;
    const zone = resolveSchedulingTimezone(plan.expertProfile?.user?.timezone);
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
      weeks: PLAN_FEASIBILITY_WEEKS,
      countBookings: true,
      // The checkout gate's count, so the notice and the refusal agree.
      planDemand: { excludeSubscriptionIds: [] },
    });

    let renewalStartsAt: string | null = null;
    if (query.data.renewsSubscriptionId) {
      const learner = await prisma.learnerProfile.findUnique({
        where: { userId: session.user.id },
        select: { id: true },
      });
      if (learner) {
        try {
          const period = await resolveSubscriptionCheckoutPeriod(prisma, {
            schedulingPeriodStartsAt: query.data.startsAt,
            renewsSubscriptionId: query.data.renewsSubscriptionId,
            learnerProfileId: learner.id,
            plan: {
              id: subscriptionPlanId,
              sessionsPerWeek: plan.sessionsPerWeek,
              durationInMonths: plan.durationInMonths,
            },
            schedulingTimezone: zone,
            now: new Date(now),
          });
          renewalStartsAt = period?.startsAt.toISOString() ?? null;
        } catch (error) {
          if (!(error instanceof BookingRuleError)) throw error;
        }
      }
    }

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
