import {
  openPlanEdit,
  planOwnedByUser,
  requireSignedIn,
} from "@/lib/api/plans/owned-plan";
import { planRouteFailure } from "@/lib/api/plans/plan-route-failure";
import { readJsonBody } from "@/lib/api/parse";
import { PROFILE_OWNER_SELECT } from "@/lib/booking/list-selects";
import prisma from "@/lib/prisma";
import { NextRequest, NextResponse } from "next/server";
import { patchOf } from "@/schemas/common/patch";
import { ConsultationPlanBodySchema } from "@/schemas/plans";
import { assertScreenShareNotLowered } from "@/lib/api/plans/screen-share";
import { assertPlanPriceWithinBounds } from "@/lib/payments/pricing/price-bounds";
import {
  claimPlanTerms,
  editedTerms,
  planEditRefusal,
} from "@/lib/api/plans/plan-edit-guard";
import { faqReplaceNested } from "@/lib/api/plans/content";
import { findOrCreateTopics } from "@/lib/topics";
import { planJson } from "@/lib/api/plans/plan-json";
import {
  archivedAtForArchive,
  parsePlanArchiveBody,
  PLAN_ORG_GOVERNED_RESPONSE,
  PLAN_ARCHIVE_RESPONSE_NOTE,
} from "@/lib/api/plans/archive";

import {
  deleteUntouchedOffering,
  offeringDeleteRefusal,
  OfferingInUseError,
  UNTOUCHED_CONSULTATION_PLAN,
} from "@/lib/booking/offering-delete";
import { planExpertSelect } from "@/lib/api/plans/expert-projection";
import { freezeConsultationPrice } from "@/lib/booking/sold-terms";
import { canViewPlanById } from "@/lib/data/plan-viewable";
import { purgePlanSurfaces } from "@/lib/data/public-cache";
import { publicProfileFacts } from "@/lib/profiles/public-profile";
import {
  SessionLookupFailedError,
  sessionLookupFailedResponse,
} from "@/lib/auth/session-lookup-error";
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
        expertProfile: {
          select: { ...planExpertSelect, ...publicProfileFacts },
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
      { data: planJson(consultationPlan) },
      { status: 200 },
    );
  } catch (error) {
    if (error instanceof SessionLookupFailedError) {
      return sessionLookupFailedResponse();
    }
    return planRouteFailure(error, "consultation plan", "fetching");
  }
}

const openEdit = (
  params: Promise<{ consultationPlanId: string }>,
  verb: "update" | "delete",
) =>
  openPlanEdit({
    noun: "consultation plan",
    verb,
    planId: params.then((p) => p.consultationPlanId),
    load: (id) =>
      prisma.consultationPlan.findUnique({
        where: { id },
        include: { expertProfile: PROFILE_OWNER_SELECT },
      }),
    ownerUserId: (plan) => plan.expertProfile.userId,
  });

export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ consultationPlanId: string }> },
) {
  try {
    const opened = await openEdit(params, "update");
    if (!opened.ok) return opened.response;
    const { planId: consultationPlanId, plan: existingPlan } = opened;

    const read = await readJsonBody(request);
    if (read.error) return read.error;
    const body = read.body;

    // Validate input with Zod schema (partial for updates)
    const validationResult = patchOf(ConsultationPlanBodySchema).safeParse(
      body,
    );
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
      screenShare: existingPlan.screenShare,
    };
    const { terms, changed } = editedTerms(storedTerms, {
      pricePaise:
        validatedData.pricePaise === undefined
          ? undefined
          : Math.round(validatedData.pricePaise),
      durationInHours: validatedData.durationInHours,
      screenShare: validatedData.screenShare,
    });
    if (changed) {
      assertPlanPriceWithinBounds({
        kind: "SESSION",
        pricePaise: terms.pricePaise,
        durationInHours: terms.durationInHours,
        screenShare: terms.screenShare,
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
      await assertScreenShareNotLowered(
        tx,
        { kind: "consultation", id: consultationPlanId },
        { stored: storedTerms.screenShare, edited: terms.screenShare },
      );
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
          expertProfile: { select: planExpertSelect },
          consultations: true,
          topics: true,
          faqs: { orderBy: { order: "asc" } },
        },
      });
    });

    await purgePlanSurfaces(existingPlan);
    return NextResponse.json(
      {
        data: planJson(consultationPlan),
        feasibilityWarnings:
          await publishedConsultationWarnings(consultationPlan),
      },
      { status: 200 },
    );
  } catch (error) {
    const refusal = planEditRefusal(error);
    if (refusal) return refusal;
    return planRouteFailure(error, "consultation plan", "updating");
  }
}

/**
 * Sole-owner archive/restore — an expert stops selling a 1:1
 * offering without the org-catalog bulk-archive path and without the
 * DELETE this plan family refuses once it has associated consultations.
 */
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ consultationPlanId: string }> },
) {
  try {
    const signedIn = await requireSignedIn();
    if (!signedIn.ok) return signedIn.response;
    const { session } = signedIn;

    const { consultationPlanId } = await params;

    const parsedBody = await parsePlanArchiveBody(request);
    if (!parsedBody.ok) {
      return NextResponse.json(
        { error: parsedBody.error, details: parsedBody.details },
        { status: 400 },
      );
    }
    const { archived } = parsedBody;

    const found = await prisma.consultationPlan.findUnique({
      where: { id: consultationPlanId },
      include: { expertProfile: PROFILE_OWNER_SELECT },
    });
    const owned = planOwnedByUser(found, {
      noun: "consultation plan",
      verb: "update",
      userId: session.user.id,
      ownerUserId: (plan) => plan.expertProfile.userId,
    });
    if (!owned.ok) return owned.response;
    const existingPlan = owned.plan;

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

    await purgePlanSurfaces(existingPlan);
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
    return planRouteFailure(error, "consultation plan", "archiving");
  }
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ consultationPlanId: string }> },
) {
  try {
    const opened = await openEdit(params, "delete");
    if (!opened.ok) return opened.response;
    const { planId: consultationPlanId, session } = opened;

    // #1846 CT-02 — the no-history guard rides the DELETE's WHERE inside one
    // Serializable transaction (lib/booking/offering-delete.ts); the old
    // findMany-then-delete let a request land in between and cascade away.
    const ownedPlan = {
      id: consultationPlanId,
      expertProfile: { userId: session.user.id },
    };
    const consultationPlan = await deleteUntouchedOffering(
      "CONSULTATION",
      consultationPlanId,
      async (tx) => {
        const plan = await tx.consultationPlan.findFirst({
          where: ownedPlan,
          include: {
            expertProfile: { select: planExpertSelect },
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

    await purgePlanSurfaces(consultationPlan);
    return NextResponse.json(
      { data: planJson(consultationPlan) },
      { status: 200 },
    );
  } catch (error) {
    const refusal = offeringDeleteRefusal(error);
    if (refusal) {
      return NextResponse.json(refusal.body, { status: refusal.status });
    }
    return planRouteFailure(error, "consultation plan", "deleting");
  }
}
