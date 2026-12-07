import { readJsonBody } from "@/lib/api/parse";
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
import { findOrCreateTopics, transformTopicsToStrings } from "@/lib/topics";
import { subscriptionPlanTotals } from "@/lib/booking/entitlement";
import {
  oneOnOnePlanListCacheHeaders,
  oneOnOnePlanListWhere,
} from "@/lib/api/plans/visibility";
import { getMinTrialPriceInPaise } from "@/lib/trials/pricing-config";
import {
  assertSubscriptionPlanFloor,
  planEditRefusal,
} from "@/lib/api/plans/plan-edit-guard";

import { getSession } from "@/lib/auth-server";
import * as Sentry from "@sentry/nextjs";
export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const consultantId = searchParams.get("consultantId");
    // Bounded: see consultations GET — no caller asks for more than 10.
    const page = Math.max(
      1,
      Number.parseInt(searchParams.get("page") || "1") || 1,
    );
    const limit = Math.min(
      50,
      Math.max(1, Number.parseInt(searchParams.get("limit") || "10") || 10),
    );
    const skip = (page - 1) * limit;

    // #726 — public marketplace must not surface ORG_ONLY plans; #1527 Q4 —
    // nor drafts, except to the owner's planner (the only consultantId caller).
    // A failed session read degrades to the public list, never a 500.
    const viewer = consultantId
      ? await getSession().catch((error: unknown) => {
          Sentry.captureException(error, { tags: { subsystem: "plans" } });
          return null;
        })
      : null;
    const where = oneOnOnePlanListWhere(
      consultantId,
      viewer?.user?.consultantProfileId,
    );

    const [subscriptionPlans, total] = await Promise.all([
      prisma.subscriptionPlan.findMany({
        relationLoadStrategy: "join",
        where,
        include: {
          consultantProfile: { select: planConsultantSelect },
          topics: true,
          subscriptionContents: {
            orderBy: { order: "asc" },
          },
          // The offering editor hydrates from this list and PUTs the whole FAQ
          // array back, so a list that omits them saves an empty set over them.
          ...planContentInclude,
        },
        skip,
        take: limit,
      }),
      prisma.subscriptionPlan.count({ where }),
    ]);

    // Transform topics from objects to strings
    const transformedPlans = subscriptionPlans.map(transformTopicsToStrings);

    return NextResponse.json(
      {
        data: transformedPlans,
        meta: {
          total,
          page,
          limit,
          totalPages: Math.ceil(total / limit),
        },
      },
      {
        status: 200,
        // Public marketplace list — CDN-cached like the sibling plan lists.
        headers: oneOnOnePlanListCacheHeaders(consultantId),
      },
    );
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
    // Authentication check
    const session = await getSession();
    if (!session?.user?.id) {
      return NextResponse.json(
        { error: "Authentication required" },
        { status: 401 },
      );
    }

    const read = await readJsonBody(request);
    if (read.error) return read.error;
    const body = read.body;
    const { consultantProfileId, ...planData } = body;

    if (!consultantProfileId) {
      return NextResponse.json(
        { error: "Consultant profile ID is required" },
        { status: 400 },
      );
    }

    // Verify ownership - user must own this consultant profile
    const consultantProfile = await prisma.consultantProfile.findFirst({
      where: {
        id: consultantProfileId,
        userId: session.user.id,
      },
    });

    if (!consultantProfile) {
      return NextResponse.json(
        {
          error:
            "You do not have permission to create plans for this consultant profile",
        },
        { status: 403 },
      );
    }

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
    const { durationInMonths, totalSessions, totalHours } =
      subscriptionPlanTotals({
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
      consultantProfileId,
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
    const subscriptionContents = body.subscriptionContents as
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

    const newSubscriptionPlan = await prisma.subscriptionPlan.create({
      data: {
        title: validatedData.title,
        description: validatedData.description,
        durationInMonths,
        durationInWeeks,
        pricePaise: Math.round(validatedData.pricePaise),
        priceCurrency: validatedData.priceCurrency,
        sessionsPerWeek: validatedData.sessionsPerWeek,
        sessionDurationInHours,
        totalSessions,
        totalHours,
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
        consultantProfile: { connect: { id: consultantProfileId } },
        topics:
          topicIds.length > 0
            ? { connect: topicIds.map((id) => ({ id })) }
            : undefined,
        subscriptionContents:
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
        consultantProfile: PROFILE_OWNER_SELECT,
        topics: true,
        faqs: { orderBy: { order: "asc" } },
        subscriptionContents: {
          orderBy: { order: "asc" },
        },
      },
    });

    // Transform topics to strings in response
    return NextResponse.json(
      {
        data: transformTopicsToStrings(newSubscriptionPlan),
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
