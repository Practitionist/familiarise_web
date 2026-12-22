import {
  openOneOnOnePlanCreate,
  oneOnOnePlanListResponse,
  readOneOnOnePlanList,
} from "@/lib/api/plans/one-on-one-plan-request";
import { PROFILE_OWNER_SELECT } from "@/lib/booking/list-selects";
import prisma from "@/lib/prisma";
import { planConsultantSelect } from "@/lib/api/plans/consultant-projection";
import { NextRequest, NextResponse } from "next/server";
import { SubscriptionPlanBodySchema } from "@/schemas/plans";
import { planPublishFeasibility } from "@/lib/booking/feasibility";
import { MAX_SUBSCRIPTION_SESSIONS_PER_DAY } from "@/utils/scheduling-engine/sessionCaps";
import {
  curriculumCreateNested,
  faqCreateNested,
  planContentInclude,
} from "@/lib/api/plans/content";
import { findOrCreateTopics } from "@/lib/topics";
import { planJson } from "@/lib/api/plans/plan-json";
import { purgePlanSurfaces } from "@/lib/data/public-cache";
import { subscriptionPlanTotals } from "@/lib/booking/entitlement";

import { getMinTrialPriceInPaise } from "@/lib/trials/pricing-config";
import {
  assertSubscriptionPlanFloor,
  planEditRefusal,
} from "@/lib/api/plans/plan-edit-guard";

import * as Sentry from "@sentry/nextjs";
export async function GET(request: NextRequest) {
  try {
    const list = await readOneOnOnePlanList(new URL(request.url).searchParams);
    const { where, skip, limit } = list;

    const [subscriptionPlans, total] = await Promise.all([
      prisma.mentorshipPlan.findMany({
        relationLoadStrategy: "join",
        where,
        include: {
          expertProfile: { select: planConsultantSelect },
          topics: true,
          mentorshipContents: {
            orderBy: { order: "asc" },
          },
          // The offering editor hydrates from this list and PUTs the whole FAQ
          // array back, so a list that omits them saves an empty set over them.
          ...planContentInclude,
        },
        skip,
        take: limit,
      }),
      prisma.mentorshipPlan.count({ where }),
    ]);

    // Transform topics from objects to strings
    const transformedPlans = subscriptionPlans.map(planJson);

    return oneOnOnePlanListResponse(transformedPlans, list, total);
  } catch (error) {
    console.error("Error fetching subscription plans:", error);
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "bookings" } },
    );
    return NextResponse.json(
      { error: "An error occurred while fetching subscription plans" },
      { status: 500 },
    );
  }
}

export async function POST(request: NextRequest) {
  try {
    const opened = await openOneOnOnePlanCreate(request);
    if (!opened.ok) return opened.response;
    const { expertProfileId: consultantProfileId, planData } = opened;

    // Validate input with Zod schema
    const validationResult = SubscriptionPlanBodySchema.safeParse(planData);
    if (!validationResult.success) {
      return NextResponse.json(
        {
          error: "Validation failed",
          code: "VALIDATION_FAILED",
          details: validationResult.error.issues,
        },
        { status: 400 },
      );
    }

    const validatedData = validationResult.data;

    // Find or create topics by name
    const topicIds = await findOrCreateTopics(validatedData.topics ?? []);

    // Sessions = weeks × sessions a week; a weeks plan derives its months.
    const sessionDurationInHours = validatedData.sessionDurationInHours ?? 1.0;
    const durationInWeeks = validatedData.durationInWeeks ?? null;
    const { durationInMonths, totalSessions } = subscriptionPlanTotals({
      sessionsPerWeek: validatedData.sessionsPerWeek || 1,
      durationInMonths: validatedData.durationInMonths,
      durationInWeeks,
      sessionDurationInHours,
    });

    assertSubscriptionPlanFloor({
      pricePaise: Math.round(validatedData.pricePaise),
      sessionDurationInHours,
      totalSessions,
      durationInWeeks,
    });

    // A published plan must be deliverable from the expert's published hours.
    const feasibility = await planPublishFeasibility(prisma, {
      expertProfileId: consultantProfileId,
      sessionsPerWeek: validatedData.sessionsPerWeek,
      sessionMinutes: Math.round(sessionDurationInHours * 60),
      perDayCap: MAX_SUBSCRIPTION_SESSIONS_PER_DAY,
      publishing: (validatedData.status ?? "PUBLISHED") === "PUBLISHED",
    });
    if (feasibility.refusal) {
      return NextResponse.json(feasibility.refusal.body, {
        status: feasibility.refusal.status,
      });
    }

    // Trial fields — Zod-validated; free by default until paid-trial
    // checkout is wired (the wiring PR flips the default to ₹100).
    const trialEnabled = validatedData.trialEnabled ?? false;
    const trialDurationMinutes = validatedData.trialDurationMinutes ?? 30;
    const trialPricePaise = validatedData.trialPricePaise ?? 0;

    if (trialEnabled) {
      const floor = await getMinTrialPriceInPaise();
      if (trialPricePaise < floor) {
        return NextResponse.json(
          { error: `Trial price must be at least ₹${floor / 100}` },
          { status: 400 },
        );
      }
    }

    // Handle subscription contents (roadmap)
    const subscriptionContents = planData.mentorshipContents as
      | Array<{
          title: string;
          description: string;
          contentType?: string;
          contentUrl?: string;
          order: number;
          hoursAllotted?: number;
          sectionLabel?: string | null;
          outcomes?: string[];
        }>
      | undefined;

    const newSubscriptionPlan = await prisma.mentorshipPlan.create({
      data: {
        title: validatedData.title,
        description: validatedData.description,
        durationInMonths,
        durationInWeeks,
        pricePaise: Math.round(validatedData.pricePaise),
        sessionsPerWeek: validatedData.sessionsPerWeek,
        sessionDurationInHours,
        totalSessions,
        emailSupport: validatedData.emailSupport,
        language: validatedData.language,
        level: validatedData.level,
        prerequisites: validatedData.prerequisites,
        materialProvided: validatedData.materialProvided,
        learningOutcomes: validatedData.learningOutcomes,
        subtitle: validatedData.subtitle,
        targetAudience: validatedData.targetAudience,
        whatsIncluded: validatedData.whatsIncluded,
        faqs: faqCreateNested(validatedData.faqs),
        recordingEnabled: validatedData.recordingEnabled,
        // #1527 Q4 — absent means PUBLISHED on create and unchanged on update.
        status: validatedData.status,
        trialEnabled,
        trialDurationMinutes,
        trialPricePaise,
        expertProfile: { connect: { id: consultantProfileId } },
        topics:
          topicIds.length > 0
            ? { connect: topicIds.map((id) => ({ id })) }
            : undefined,
        mentorshipContents:
          subscriptionContents && subscriptionContents.length > 0
            ? curriculumCreateNested(
                subscriptionContents.map((c) => ({
                  ...c,
                  hoursAllotted: c.hoursAllotted ?? 1.0,
                })),
              )
            : undefined,
      },
      include: {
        expertProfile: PROFILE_OWNER_SELECT,
        topics: true,
        faqs: { orderBy: { order: "asc" } },
        mentorshipContents: {
          orderBy: { order: "asc" },
        },
      },
    });

    await purgePlanSurfaces(newSubscriptionPlan);
    // Transform topics to strings in response
    return NextResponse.json(
      {
        data: planJson(newSubscriptionPlan),
        feasibilityWarnings: feasibility.warnings,
      },
      { status: 201 },
    );
  } catch (error) {
    const refusal = planEditRefusal(error);
    if (refusal) return refusal;
    console.error("Error creating subscription plan:", error);
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "bookings" } },
    );
    return NextResponse.json(
      { error: "An error occurred while creating the subscription plan" },
      { status: 500 },
    );
  }
}
