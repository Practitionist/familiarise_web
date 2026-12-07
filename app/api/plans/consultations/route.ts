import { readJsonBody } from "@/lib/api/parse";
import { PROFILE_OWNER_SELECT } from "@/lib/booking/list-selects";
import prisma from "@/lib/prisma";
import { planConsultantSelect } from "@/lib/api/plans/consultant-projection";
import { NextRequest, NextResponse } from "next/server";
import { ConsultationPlanBodySchema } from "@/schemas/plans";
import { assertPlanPriceWithinBounds } from "@/lib/payments/pricing/price-bounds";
import { planEditRefusal } from "@/lib/api/plans/plan-edit-guard";
import { findOrCreateTopics, transformTopicsToStrings } from "@/lib/topics";
import {
  oneOnOnePlanListCacheHeaders,
  oneOnOnePlanListWhere,
} from "@/lib/api/plans/visibility";
import { faqCreateNested, planContentInclude } from "@/lib/api/plans/content";
import * as Sentry from "@sentry/nextjs";
import { getSession } from "@/lib/auth-server";
import { publishedConsultationWarnings } from "@/lib/api/plans/consultation-warnings";

export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const consultantId = searchParams.get("consultantId");
    // Bounded: an uncapped `take` lets one request scan the whole table
    // (DoS shape). No caller asks for more than the default 10.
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

    const [consultationPlans, total] = await Promise.all([
      prisma.consultationPlan.findMany({
        relationLoadStrategy: "join",
        where,
        include: {
          consultantProfile: { select: planConsultantSelect },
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
    const transformedPlans = consultationPlans.map(transformTopicsToStrings);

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
        // Public marketplace list — same convention as the sibling
        // webinars/classes lists (paginatedResponse): CDN-cached 60s with
        // background revalidation instead of hitting Postgres per visit.
        headers: oneOnOnePlanListCacheHeaders(consultantId),
      },
    );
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
    });

    // Find or create topics by name
    const topicIds = await findOrCreateTopics(validatedData.topics ?? []);

    const newConsultationPlan = await prisma.consultationPlan.create({
      data: {
        title: validatedData.title,
        description: validatedData.description,
        durationInHours: validatedData.durationInHours,
        pricePaise: Math.round(validatedData.pricePaise),
        priceCurrency: validatedData.priceCurrency,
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
        consultantProfile: { connect: { id: consultantProfileId } },
        topics:
          topicIds.length > 0
            ? { connect: topicIds.map((id) => ({ id })) }
            : undefined,
      },
      include: {
        consultantProfile: PROFILE_OWNER_SELECT,
        topics: true,
        faqs: { orderBy: { order: "asc" } },
      },
    });

    // Transform topics to strings in response
    return NextResponse.json(
      {
        data: transformTopicsToStrings(newConsultationPlan),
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
