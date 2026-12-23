import * as Sentry from "@sentry/nextjs";
import prisma from "@/lib/prisma";
import { blockingTrialWhere } from "@/lib/trials/eligibility";
import { NextRequest, NextResponse } from "next/server";
import { requireApiAuth, isPrivileged } from "@/lib/auth-helpers";
import {
  oneOnOnePlanDiscoverableWhere,
  planSaleRefusal,
} from "@/lib/api/plans/visibility";
import { canViewPlanDetail } from "@/lib/data/plan-viewable";
import {
  publicExpertProfileWhere,
  publicProfileFacts,
} from "@/lib/profiles/public-profile";

/**
 * GET /api/trials/check-eligibility
 * Check if a consultee is eligible to request a trial for a specific consultant
 *
 * Query params:
 * - learnerProfileId: The consultee's profile ID
 * - consultantProfileId: The consultant's profile ID
 * - subscriptionPlanId: Optional - check if specific plan has trial enabled
 */
export async function GET(request: NextRequest) {
  const authResult = await requireApiAuth();
  if (authResult.error) return authResult.error;
  const { session } = authResult;

  const { searchParams } = new URL(request.url);
  const learnerProfileId = searchParams.get("learnerProfileId");
  const consultantProfileId = searchParams.get("expertProfileId");
  const subscriptionPlanId = searchParams.get("mentorshipPlanId");

  if (!learnerProfileId || !consultantProfileId) {
    return NextResponse.json(
      { error: "learnerProfileId and consultantProfileId are required" },
      { status: 400 },
    );
  }

  // IDOR protection: non-privileged users can only check their own eligibility
  if (!isPrivileged(session.user.role)) {
    if (
      learnerProfileId !== session.user.learnerProfileId &&
      consultantProfileId !== session.user.expertProfileId
    ) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }
  }

  // Only the expert sees their own hidden plans; everyone else gets what the public lists show.
  const isOwner = consultantProfileId === session.user.expertProfileId;

  try {
    // Only the pair's live or delivered trial blocks; ended ones stay as history.
    const blockingTrial = await prisma.trial.findFirst({
      where: blockingTrialWhere({
        learnerProfileId,
        expertProfileId: consultantProfileId,
      }),
      orderBy: { requestedAt: "desc" },
      select: {
        id: true,
        status: true,
        mentorshipPlanId: true,
        requestedAt: true,
      },
    });

    // If specific plan is requested, check if it has trial enabled
    let planTrialEnabled = true;
    let planTrialDuration = 30;
    let planTrialPriceInPaise = 0;
    // #1527 Q4 — a DRAFT plan takes no new trial requests.
    let planNotPublished = false;

    if (subscriptionPlanId) {
      const plan = await prisma.mentorshipPlan.findFirst({
        where: { id: subscriptionPlanId, expertProfileId: consultantProfileId },
        select: {
          trialEnabled: true,
          trialDurationMinutes: true,
          trialPricePaise: true,
          title: true,
          status: true,
          visibility: true,
          organizationId: true,
          archivedAt: true,
          expertProfile: { select: publicProfileFacts },
        },
      });

      // The plan page's rule: an organisation's members see its organisation-only plans.
      if (!plan || !(await canViewPlanDetail(plan, session))) {
        return NextResponse.json(
          { error: "Subscription plan not found" },
          { status: 404 },
        );
      }

      planTrialEnabled = plan.trialEnabled;
      planTrialDuration = plan.trialDurationMinutes;
      planTrialPriceInPaise = plan.trialPricePaise;
      planNotPublished = planSaleRefusal(plan) !== null;
    }

    // Get all plans with trial enabled for this consultant
    const plansWithTrialEnabled = await prisma.mentorshipPlan.findMany({
      where: {
        expertProfileId: consultantProfileId,
        trialEnabled: true,
        ...oneOnOnePlanDiscoverableWhere(),
        ...(isOwner ? {} : { expertProfile: publicExpertProfileWhere }),
      },
      select: {
        id: true,
        title: true,
        trialDurationMinutes: true,
        trialPricePaise: true,
      },
    });

    // Without a plan, a trial is on offer only through a plan the reader can see.
    if (!subscriptionPlanId)
      planTrialEnabled = plansWithTrialEnabled.length > 0;
    const isEligible = !blockingTrial && planTrialEnabled && !planNotPublished;
    let reason: string | null = null;
    if (blockingTrial) {
      reason =
        "You have already requested or completed a trial with this consultant";
    } else if (planNotPublished) {
      reason = "This plan isn't available to book right now.";
    } else if (!planTrialEnabled) {
      reason = subscriptionPlanId
        ? "This plan does not offer trials"
        : "This expert isn't offering a trial right now.";
    }

    return NextResponse.json({
      data: {
        isEligible,
        hasExistingTrial: !!blockingTrial,
        existingTrial: blockingTrial
          ? {
              id: blockingTrial.id,
              status: blockingTrial.status,
              mentorshipPlanId: blockingTrial.mentorshipPlanId,
              requestedAt: blockingTrial.requestedAt,
            }
          : null,
        planTrialEnabled,
        planTrialDuration,
        planTrialPriceInPaise,
        plansWithTrialEnabled,
        reason,
      },
    });
  } catch (error) {
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "trials" } },
    );
    console.error("Error checking trial eligibility:", error);
    return NextResponse.json(
      { error: "An error occurred while checking trial eligibility" },
      { status: 500 },
    );
  }
}
