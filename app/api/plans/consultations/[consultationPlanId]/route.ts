import { readJsonBody } from "@/lib/api/parse";
import { PROFILE_OWNER_SELECT } from "@/lib/booking/list-selects";
import prisma from "@/lib/prisma";
import { Prisma } from "@prisma/client";
import { NextRequest, NextResponse } from "next/server";
import { ConsultationPlanBodySchema } from "@/schemas/plans";
import { assertPlanPriceWithinBounds } from "@/lib/payments/pricing/price-bounds";
import {
  claimPlanTerms,
  editedTerms,
  planEditRefusal,
} from "@/lib/api/plans/plan-edit-guard";
import { faqReplaceNested } from "@/lib/api/plans/content";
import { findOrCreateTopics, transformTopicsToStrings } from "@/lib/topics";
import {
  archivedAtForArchive,
  parsePlanArchiveBody,
  PLAN_ORG_GOVERNED_RESPONSE,
  PLAN_ARCHIVE_RESPONSE_NOTE,
} from "@/lib/api/plans/archive";

import { getSession } from "@/lib/auth-server";
import {
  deleteUntouchedOffering,
  offeringDeleteRefusal,
  OfferingInUseError,
  UNTOUCHED_CONSULTATION_PLAN,
} from "@/lib/booking/offering-delete";
import { planConsultantSelect } from "@/lib/api/plans/consultant-projection";
import { freezeConsultationPrice } from "@/lib/booking/sold-terms";
import { canViewPlanById } from "@/lib/data/plan-viewable";
import { publicProfileFacts } from "@/lib/profiles/public-profile";
import {
  SessionLookupFailedError,
  sessionLookupFailedResponse,
} from "@/lib/auth/session-lookup-error";
import * as Sentry from "@sentry/nextjs";
import { publishedConsultationWarnings } from "@/lib/api/plans/consultation-warnings";

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ consultationPlanId: string }> },
) {
  try {
    const { consultationPlanId } = await params;
    // #1527 Q4 — no booking rows: this GET is open to any caller, and neither
    // the editor nor checkout reads them.
    const consultationPlan = await prisma.consultationPlan.findUniqueOrThrow({
      relationLoadStrategy: "join",
      where: { id: consultationPlanId },
      include: {
        consultantProfile: {
          select: { ...planConsultantSelect, ...publicProfileFacts },
        },
        topics: true,
        faqs: { orderBy: { order: "asc" } },
      },
    });

    // A draft or archived plan is readable by its author only.
    if (!(await canViewPlanById(consultationPlan))) {
      return NextResponse.json(
        { error: "Consultation plan not found" },
        { status: 404 },
      );
    }

    return NextResponse.json(
      { data: transformTopicsToStrings(consultationPlan) },
      { status: 200 },
    );
  } catch (error) {
    if (error instanceof SessionLookupFailedError) {
      return sessionLookupFailedResponse();
    }
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2025"
    ) {
      return NextResponse.json(
        { error: "Consultation plan not found" },
        { status: 404 },
      );
    }
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "bookings" } },
    );
    console.error("Error fetching consultation plan:", error);
    return NextResponse.json(
      { error: "An error occurred while fetching the consultation plan" },
      { status: 500 },
    );
  }
}

export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ consultationPlanId: string }> },
) {
  try {
    // Authentication check
    const session = await getSession();
    if (!session?.user?.id) {
      return NextResponse.json(
        { error: "Authentication required" },
        { status: 401 },
      );
    }

    const { consultationPlanId } = await params;

    // Verify ownership - user must own this consultation plan
    const existingPlan = await prisma.consultationPlan.findUnique({
      where: { id: consultationPlanId },
      include: { consultantProfile: PROFILE_OWNER_SELECT },
    });

    if (!existingPlan) {
      return NextResponse.json(
        { error: "Consultation plan not found" },
        { status: 404 },
      );
    }

    if (existingPlan.consultantProfile.userId !== session.user.id) {
      return NextResponse.json(
        {
          error: "You do not have permission to update this consultation plan",
        },
        { status: 403 },
      );
    }

    const read = await readJsonBody(request);
    if (read.error) return read.error;
    const body = read.body;

    // Validate input with Zod schema (partial for updates)
    const validationResult =
      ConsultationPlanBodySchema.partial().safeParse(body);
    if (!validationResult.success) {
      return NextResponse.json(
        { error: "Validation failed", details: validationResult.error.issues },
        { status: 400 },
      );
    }

    const validatedData = validationResult.data;

    // Only an edit that changes the stored price or length is held to the floor.
    const storedTerms = {
      pricePaise: existingPlan.pricePaise,
      durationInHours: existingPlan.durationInHours,
    };
    const { terms, changed } = editedTerms(storedTerms, {
      pricePaise:
        validatedData.pricePaise === undefined
          ? undefined
          : Math.round(validatedData.pricePaise),
      durationInHours: validatedData.durationInHours,
    });
    if (changed) {
      assertPlanPriceWithinBounds({
        kind: "SESSION",
        pricePaise: terms.pricePaise,
        durationInHours: terms.durationInHours,
      });
    }

    // Handle topics if provided
    let topicsUpdate = {};
    if (validatedData.topics !== undefined) {
      const topicIds = await findOrCreateTopics(validatedData.topics);
      topicsUpdate = {
        topics: { set: topicIds.map((id) => ({ id })) },
      };
    }

    const consultationPlan = await prisma.$transaction(async (tx) => {
      // Requests made before the column keep the price they were made at.
      if (terms.pricePaise !== storedTerms.pricePaise) {
        await freezeConsultationPrice(tx, consultationPlanId);
      }
      // Save only against the price and length this edit was validated on.
      await claimPlanTerms(
        tx.consultationPlan.updateMany({
          where: { id: consultationPlanId, ...storedTerms },
          data: terms,
        }),
      );
      return tx.consultationPlan.update({
        where: { id: consultationPlanId },
        data: {
          title: validatedData.title,
          description: validatedData.description,
          durationInHours: validatedData.durationInHours,
          pricePaise:
            validatedData.pricePaise !== undefined
              ? Math.round(validatedData.pricePaise)
              : undefined,
          priceCurrency: validatedData.priceCurrency,
          language: validatedData.language,
          level: validatedData.level,
          prerequisites: validatedData.prerequisites,
          materialProvided: validatedData.materialProvided,
          learningOutcomes: validatedData.learningOutcomes,
          subtitle: validatedData.subtitle,
          targetAudience: validatedData.targetAudience,
          whatsIncluded: validatedData.whatsIncluded,
          faqs: faqReplaceNested(validatedData.faqs),
          recordingEnabled: validatedData.recordingEnabled,
          // Absent means PUBLISHED on create and unchanged on update.
          status: validatedData.status,
          ...topicsUpdate,
        },
        include: {
          consultantProfile: { select: planConsultantSelect },
          consultations: true,
          topics: true,
          faqs: { orderBy: { order: "asc" } },
        },
      });
    });

    return NextResponse.json(
      {
        data: transformTopicsToStrings(consultationPlan),
        feasibilityWarnings:
          await publishedConsultationWarnings(consultationPlan),
      },
      { status: 200 },
    );
  } catch (error) {
    const refusal = planEditRefusal(error);
    if (refusal) return refusal;
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2025"
    ) {
      return NextResponse.json(
        { error: "Consultation plan not found" },
        { status: 404 },
      );
    }
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "bookings" } },
    );
    console.error("Error updating consultation plan:", error);
    return NextResponse.json(
      { error: "An error occurred while updating the consultation plan" },
      { status: 500 },
    );
  }
}

/**
 * Sole-owner archive/restore (#1494) — a consultant stops selling a 1:1
 * offering without the org-catalog bulk-archive path and without the
 * DELETE this plan family refuses once it has associated consultations.
 */
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ consultationPlanId: string }> },
) {
  try {
    const session = await getSession();
    if (!session?.user?.id) {
      return NextResponse.json(
        { error: "Authentication required" },
        { status: 401 },
      );
    }

    const { consultationPlanId } = await params;

    const parsedBody = await parsePlanArchiveBody(request);
    if (!parsedBody.ok) {
      return NextResponse.json(
        { error: parsedBody.error, details: parsedBody.details },
        { status: 400 },
      );
    }
    const { archived } = parsedBody;

    const existingPlan = await prisma.consultationPlan.findUnique({
      where: { id: consultationPlanId },
      include: { consultantProfile: PROFILE_OWNER_SELECT },
    });

    if (!existingPlan) {
      return NextResponse.json(
        { error: "Consultation plan not found" },
        { status: 404 },
      );
    }

    if (existingPlan.consultantProfile.userId !== session.user.id) {
      return NextResponse.json(
        {
          error: "You do not have permission to update this consultation plan",
        },
        { status: 403 },
      );
    }

    if (existingPlan.organizationId) {
      return NextResponse.json(PLAN_ORG_GOVERNED_RESPONSE, { status: 403 });
    }

    const consultationPlan = await prisma.consultationPlan.update({
      where: { id: consultationPlanId },
      data: {
        archivedAt: archived
          ? archivedAtForArchive(existingPlan.archivedAt)
          : null,
      },
    });

    return NextResponse.json(
      {
        data: {
          id: consultationPlan.id,
          archivedAt: consultationPlan.archivedAt,
        },
        message: PLAN_ARCHIVE_RESPONSE_NOTE,
      },
      { status: 200 },
    );
  } catch (error) {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2025"
    ) {
      return NextResponse.json(
        { error: "Consultation plan not found" },
        { status: 404 },
      );
    }
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "bookings" } },
    );
    console.error("Error archiving consultation plan:", error);
    return NextResponse.json(
      { error: "An error occurred while updating the consultation plan" },
      { status: 500 },
    );
  }
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ consultationPlanId: string }> },
) {
  try {
    // Authentication check
    const session = await getSession();
    if (!session?.user?.id) {
      return NextResponse.json(
        { error: "Authentication required" },
        { status: 401 },
      );
    }

    const { consultationPlanId } = await params;

    // Verify ownership - user must own this consultation plan
    const existingPlan = await prisma.consultationPlan.findUnique({
      where: { id: consultationPlanId },
      include: { consultantProfile: PROFILE_OWNER_SELECT },
    });

    if (!existingPlan) {
      return NextResponse.json(
        { error: "Consultation plan not found" },
        { status: 404 },
      );
    }

    if (existingPlan.consultantProfile.userId !== session.user.id) {
      return NextResponse.json(
        {
          error: "You do not have permission to delete this consultation plan",
        },
        { status: 403 },
      );
    }

    // #1846 CT-02 — the no-history guard rides the DELETE's WHERE inside one
    // Serializable transaction (lib/booking/offering-delete.ts); the old
    // findMany-then-delete let a request land in between and cascade away.
    const ownedPlan = {
      id: consultationPlanId,
      consultantProfile: { userId: session.user.id },
    };
    const consultationPlan = await deleteUntouchedOffering(
      "CONSULTATION",
      consultationPlanId,
      async (tx) => {
        const plan = await tx.consultationPlan.findFirst({
          where: ownedPlan,
          include: {
            consultantProfile: { select: planConsultantSelect },
            topics: true,
          },
        });
        if (!plan) return null;
        const { count } = await tx.consultationPlan.deleteMany({
          where: { ...ownedPlan, ...UNTOUCHED_CONSULTATION_PLAN },
        });
        if (count === 0) throw new OfferingInUseError("CONSULTATION");
        return plan;
      },
    );
    if (!consultationPlan) {
      return NextResponse.json(
        { error: "Consultation plan not found" },
        { status: 404 },
      );
    }

    return NextResponse.json(
      { data: transformTopicsToStrings(consultationPlan) },
      { status: 200 },
    );
  } catch (error) {
    const refusal = offeringDeleteRefusal(error);
    if (refusal) {
      return NextResponse.json(refusal.body, { status: refusal.status });
    }
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2025"
    ) {
      return NextResponse.json(
        { error: "Consultation plan not found" },
        { status: 404 },
      );
    }
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "bookings" } },
    );
    console.error("Error deleting consultation plan:", error);
    return NextResponse.json(
      { error: "An error occurred while deleting the consultation plan" },
      { status: 500 },
    );
  }
}
