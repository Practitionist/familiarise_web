import {
  openOneOnOnePlanCreate,
  oneOnOnePlanListResponse,
  readOneOnOnePlanList,
} from "@/lib/api/plans/one-on-one-plan-request";
import { PROFILE_OWNER_SELECT } from "@/lib/booking/list-selects";
import prisma from "@/lib/prisma";
import { planExpertSelect } from "@/lib/api/plans/expert-projection";
import { NextRequest, NextResponse } from "next/server";
import { ConsultationPlanBodySchema } from "@/schemas/plans";
import { assertPlanPriceWithinBounds } from "@/lib/payments/pricing/price-bounds";
import { planEditRefusal } from "@/lib/api/plans/plan-edit-guard";
import { findOrCreateTopics } from "@/lib/topics";
import { planJson } from "@/lib/api/plans/plan-json";
import { purgePlanSurfaces } from "@/lib/data/public-cache";

import { faqCreateNested, planContentInclude } from "@/lib/api/plans/content";
import * as Sentry from "@sentry/nextjs";
import { publishedConsultationWarnings } from "@/lib/api/plans/consultation-warnings";

export async function GET(request: NextRequest) {
  try {
    const list = await readOneOnOnePlanList(new URL(request.url).searchParams);
    const { where, skip, limit } = list;

    const [consultationPlans, total] = await Promise.all([
      prisma.consultationPlan.findMany({
        relationLoadStrategy: "join",
        where,
        include: {
          expertProfile: { select: planExpertSelect },
          topics: true,
          // The offering editor hydrates from this list and PUTs the whole FAQ
          // array back, so a list that omits them saves an empty set over them.
          ...planContentInclude,
        },
        skip,
        take: limit,
      }),
      prisma.consultationPlan.count({ where }),
    ]);

    // Transform topics from objects to strings
    const transformedPlans = consultationPlans.map(planJson);

    return oneOnOnePlanListResponse(transformedPlans, list, total);
  } catch (error) {
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "bookings" } },
    );
    console.error("Error fetching consultation plans:", error);
    return NextResponse.json(
      { error: "An error occurred while fetching consultation plans" },
      { status: 500 },
    );
  }
}

export async function POST(request: NextRequest) {
  try {
    const opened = await openOneOnOnePlanCreate(request);
    if (!opened.ok) return opened.response;
    const { expertProfileId, planData } = opened;

    // Validate input with Zod schema
    const validationResult = ConsultationPlanBodySchema.safeParse(planData);
    if (!validationResult.success) {
      return NextResponse.json(
        { error: "Validation failed", details: validationResult.error.issues },
        { status: 400 },
      );
    }

    const validatedData = validationResult.data;
    assertPlanPriceWithinBounds({
      kind: "SESSION",
      pricePaise: Math.round(validatedData.pricePaise),
      durationInHours: validatedData.durationInHours,
      screenShare: validatedData.screenShare,
    });

    // Find or create topics by name
    const topicIds = await findOrCreateTopics(validatedData.topics ?? []);

    const newConsultationPlan = await prisma.consultationPlan.create({
      data: {
        title: validatedData.title,
        description: validatedData.description,
        durationInHours: validatedData.durationInHours,
        pricePaise: Math.round(validatedData.pricePaise),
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
        screenShare: validatedData.screenShare,
        // #1527 Q4 — absent means PUBLISHED on create and unchanged on update.
        status: validatedData.status,
        expertProfile: { connect: { id: expertProfileId } },
        topics:
          topicIds.length > 0
            ? { connect: topicIds.map((id) => ({ id })) }
            : undefined,
      },
      include: {
        expertProfile: PROFILE_OWNER_SELECT,
        topics: true,
        faqs: { orderBy: { order: "asc" } },
      },
    });

    await purgePlanSurfaces(newConsultationPlan);
    // Transform topics to strings in response
    return NextResponse.json(
      {
        data: planJson(newConsultationPlan),
        feasibilityWarnings:
          await publishedConsultationWarnings(newConsultationPlan),
      },
      { status: 201 },
    );
  } catch (error) {
    const refusal = planEditRefusal(error);
    if (refusal) return refusal;
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "bookings" } },
    );
    console.error("Error creating consultation plan:", error);
    return NextResponse.json(
      { error: "An error occurred while creating the consultation plan" },
      { status: 500 },
    );
  }
}
