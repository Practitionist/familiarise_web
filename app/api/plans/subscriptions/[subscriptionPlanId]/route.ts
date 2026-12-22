import {
  openPlanEdit,
  planOwnedByUser,
  requireSignedIn,
} from "@/lib/api/plans/owned-plan";
import { planRouteFailure } from "@/lib/api/plans/plan-route-failure";
import { readJsonBody } from "@/lib/api/parse";
import {
  PARTY_PROFILE_SELECT,
  PROFILE_OWNER_SELECT,
} from "@/lib/booking/list-selects";
import prisma from "@/lib/prisma";
import { NextRequest, NextResponse } from "next/server";
import { patchOf } from "@/schemas/common/patch";
import { SubscriptionPlanBodySchema } from "@/schemas/plans";
import {
  planPublishFeasibility,
  type PlanFeasibilityOutcome,
} from "@/lib/booking/feasibility";
import { MAX_SUBSCRIPTION_SESSIONS_PER_DAY } from "@/utils/scheduling-engine/sessionCaps";
import {
  curriculumCreateNested,
  faqReplaceNested,
} from "@/lib/api/plans/content";
import { findOrCreateTopics } from "@/lib/topics";
import { planJson } from "@/lib/api/plans/plan-json";
import {
  activeClientsNotice,
  subscriptionPlanTotals,
} from "@/lib/booking/entitlement";
import {
  activeClientCount,
  freezeSoldTerms,
  freezeTrialPrice,
} from "@/lib/booking/sold-terms";
import { getMinTrialPriceInPaise } from "@/lib/trials/pricing-config";
import {
  assertSubscriptionPlanFloor,
  claimPlanTerms,
  editedTerms,
  planEditRefusal,
} from "@/lib/api/plans/plan-edit-guard";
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
  UNTOUCHED_SUBSCRIPTION_PLAN,
} from "@/lib/booking/offering-delete";
import { planConsultantSelect } from "@/lib/api/plans/consultant-projection";
import { canViewPlanById } from "@/lib/data/plan-viewable";
import { purgePlanSurfaces } from "@/lib/data/public-cache";
import { publicProfileFacts } from "@/lib/profiles/public-profile";
import {
  SessionLookupFailedError,
  sessionLookupFailedResponse,
} from "@/lib/auth/session-lookup-error";
/** A sold plan cannot switch between months and weeks. */
class PlanLengthUnitLockedError extends Error {
  constructor() {
    super(
      "Clients have bought this plan, so its length stays in the unit it was sold in. Publish a new plan to sell it in weeks.",
    );
    this.name = "PlanLengthUnitLockedError";
  }
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ subscriptionPlanId: string }> },
) {
  try {
    const { subscriptionPlanId } = await params;
    // #1527 Q4 — no booking rows: this GET is open to any caller, and neither
    // the editor nor checkout reads them.
    const subscriptionPlan = await prisma.mentorshipPlan.findUniqueOrThrow({
      relationLoadStrategy: "join",
      where: { id: subscriptionPlanId },
      include: {
        expertProfile: {
          select: { ...planConsultantSelect, ...publicProfileFacts },
        },
        topics: true,
        faqs: { orderBy: { order: "asc" } },
        mentorshipContents: {
          orderBy: { order: "asc" },
        },
      },
    });

    // A draft or archived plan is readable by its author only.
    if (!(await canViewPlanById(subscriptionPlan))) {
      return NextResponse.json(
        { error: "Subscription plan not found" },
        { status: 404 },
      );
    }

    // The editor asks for its live buyers so it can say a change spares them;
    // only the plan's author is told.
    const activeClients =
      request.nextUrl.searchParams.get("include") === "activeClients" &&
      (await getSession())?.user?.expertProfileId ===
        subscriptionPlan.expertProfileId
        ? await activeClientCount(prisma, subscriptionPlanId)
        : undefined;

    return NextResponse.json(
      {
        data: {
          ...planJson(subscriptionPlan),
          ...(activeClients === undefined ? {} : { activeClients }),
        },
      },
      { status: 200 },
    );
  } catch (error) {
    if (error instanceof SessionLookupFailedError) {
      return sessionLookupFailedResponse();
    }
    return planRouteFailure(error, "subscription plan", "fetching");
  }
}

const openEdit = (
  params: Promise<{ subscriptionPlanId: string }>,
  verb: "update" | "delete",
) =>
  openPlanEdit({
    noun: "subscription plan",
    verb,
    planId: params.then((p) => p.subscriptionPlanId),
    load: (id) =>
      prisma.mentorshipPlan.findUnique({
        where: { id },
        include: { expertProfile: PROFILE_OWNER_SELECT },
      }),
    ownerUserId: (plan) => plan.expertProfile.userId,
  });

export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ subscriptionPlanId: string }> },
) {
  try {
    const opened = await openEdit(params, "update");
    if (!opened.ok) return opened.response;
    const { planId: subscriptionPlanId, plan: existingPlan } = opened;

    const read = await readJsonBody(request);
    if (read.error) return read.error;
    const body = read.body;

    // Validate input with Zod schema (partial for updates)
    const validationResult = patchOf(SubscriptionPlanBodySchema).safeParse(
      body,
    );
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

    // Terms edits re-derive the plan's totals; sold subscriptions keep theirs.
    const termsChange =
      validatedData.sessionsPerWeek !== undefined ||
      validatedData.durationInMonths !== undefined ||
      validatedData.durationInWeeks !== undefined ||
      validatedData.sessionDurationInHours !== undefined;
    const durationInWeeks =
      validatedData.durationInWeeks === undefined
        ? existingPlan.durationInWeeks
        : validatedData.durationInWeeks;
    const unitSwitch =
      (existingPlan.durationInWeeks === null) !== (durationInWeeks === null);
    const derived = termsChange
      ? {
          durationInWeeks,
          ...subscriptionPlanTotals({
            sessionsPerWeek:
              validatedData.sessionsPerWeek ?? existingPlan.sessionsPerWeek,
            durationInMonths:
              validatedData.durationInMonths ?? existingPlan.durationInMonths,
            durationInWeeks,
            sessionDurationInHours:
              validatedData.sessionDurationInHours ??
              existingPlan.sessionDurationInHours,
          }),
        }
      : null;

    // Only a short pack whose edit changes the stored price or terms is held to the pack floor.
    const storedTerms = {
      pricePaise: existingPlan.pricePaise,
      sessionDurationInHours: existingPlan.sessionDurationInHours,
      totalSessions: existingPlan.totalSessions,
      durationInWeeks: existingPlan.durationInWeeks,
    };
    const { terms, changed } = editedTerms(storedTerms, {
      pricePaise:
        validatedData.pricePaise === undefined
          ? undefined
          : Math.round(validatedData.pricePaise),
      sessionDurationInHours: validatedData.sessionDurationInHours,
      totalSessions: derived?.totalSessions,
      durationInWeeks,
    });
    if (changed) {
      assertSubscriptionPlanFloor({
        pricePaise: terms.pricePaise,
        sessionDurationInHours: terms.sessionDurationInHours,
        totalSessions: terms.totalSessions,
        durationInWeeks: terms.durationInWeeks,
      });
    }

    // A cadence change or a first publish must leave the plan deliverable from
    // the expert's published hours; a published plan saved unchanged is not re-checked.
    const cadence = editedTerms(
      {
        sessionsPerWeek: existingPlan.sessionsPerWeek,
        sessionDurationInHours: existingPlan.sessionDurationInHours,
      },
      {
        sessionsPerWeek: validatedData.sessionsPerWeek,
        sessionDurationInHours: validatedData.sessionDurationInHours,
      },
    );
    const effectiveStatus = validatedData.status ?? existingPlan.status;
    const publishing =
      effectiveStatus === "PUBLISHED" &&
      (cadence.changed || existingPlan.status !== "PUBLISHED");
    const feasibility: PlanFeasibilityOutcome =
      effectiveStatus === "PUBLISHED" && !publishing
        ? { refusal: null, warnings: [] }
        : await planPublishFeasibility(prisma, {
            expertProfileId: existingPlan.expertProfileId,
            sessionsPerWeek: cadence.terms.sessionsPerWeek,
            sessionMinutes: Math.round(
              cadence.terms.sessionDurationInHours * 60,
            ),
            perDayCap: MAX_SUBSCRIPTION_SESSIONS_PER_DAY,
            publishing,
          });
    if (feasibility.refusal) {
      return NextResponse.json(feasibility.refusal.body, {
        status: feasibility.refusal.status,
      });
    }

    // Floor check on the effective post-update trial price. Untouched
    // plans are never retro-policed — only edits that set a price or
    // newly enable the trial run against the platform floor.
    const effectiveTrialEnabled =
      validatedData.trialEnabled ?? existingPlan.trialEnabled;
    if (
      effectiveTrialEnabled &&
      (validatedData.trialPricePaise !== undefined ||
        validatedData.trialEnabled === true)
    ) {
      const effectivePrice =
        validatedData.trialPricePaise ?? existingPlan.trialPricePaise;
      const floor = await getMinTrialPriceInPaise();
      if (effectivePrice < floor) {
        return NextResponse.json(
          { error: `Trial price must be at least ₹${floor / 100}` },
          { status: 400 },
        );
      }
    }

    // Handle topics if provided
    let topicsUpdate = {};
    if (validatedData.topics !== undefined) {
      const topicIds = await findOrCreateTopics(validatedData.topics);
      topicsUpdate = {
        topics: { set: topicIds.map((id) => ({ id })) },
      };
    }

    // Handle subscription contents (roadmap) if provided
    const subscriptionContents = body.mentorshipContents as
      | Array<{
          id?: string;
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

    // Trials already requested keep the price they were requested at.
    const trialPriceChange =
      validatedData.trialPricePaise !== undefined &&
      validatedData.trialPricePaise !== existingPlan.trialPricePaise;

    // Use transaction to ensure atomicity when updating subscription contents
    // This prevents data loss if the update fails after deleting old contents
    const subscriptionPlan = await prisma.$transaction(async (tx) => {
      // Save only against the price and terms this edit was validated on.
      await claimPlanTerms(
        tx.mentorshipPlan.updateMany({
          where: {
            id: subscriptionPlanId,
            ...storedTerms,
            sessionsPerWeek: existingPlan.sessionsPerWeek,
            durationInMonths: existingPlan.durationInMonths,
          },
          data: { pricePaise: terms.pricePaise },
        }),
      );
      // If subscriptionContents is provided, delete existing and create new ones
      if (subscriptionContents !== undefined) {
        await tx.mentorshipContent.deleteMany({
          where: { mentorshipPlanId: subscriptionPlanId },
        });
      }
      // A sold plan keeps the unit it was sold in; a new unit is a new plan.
      if (
        unitSwitch &&
        (await tx.mentorship.count({
          where: { mentorshipPlanId: subscriptionPlanId },
        })) > 0
      )
        throw new PlanLengthUnitLockedError();
      if (derived) await freezeSoldTerms(tx, subscriptionPlanId);
      if (trialPriceChange) await freezeTrialPrice(tx, subscriptionPlanId);

      return tx.mentorshipPlan.update({
        where: { id: subscriptionPlanId },
        data: {
          title: validatedData.title,
          description: validatedData.description,
          ...derived,
          pricePaise:
            validatedData.pricePaise !== undefined
              ? Math.round(validatedData.pricePaise)
              : undefined,
          sessionsPerWeek: validatedData.sessionsPerWeek,
          sessionDurationInHours: validatedData.sessionDurationInHours,
          emailSupport: validatedData.emailSupport,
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
          // #1527 Q4 — absent means PUBLISHED on create and unchanged on update.
          status: validatedData.status,
          trialEnabled: validatedData.trialEnabled,
          trialDurationMinutes: validatedData.trialDurationMinutes,
          trialPricePaise: validatedData.trialPricePaise,
          ...topicsUpdate,
          mentorshipContents:
            subscriptionContents !== undefined
              ? {
                  create: curriculumCreateNested(
                    subscriptionContents.map((c) => ({
                      ...c,
                      hoursAllotted: c.hoursAllotted ?? 1.0,
                    })),
                  ).create,
                }
              : undefined,
        },
        include: {
          expertProfile: PARTY_PROFILE_SELECT,
          mentorships: {
            include: {
              requestedBy: {
                include: {
                  user: {
                    select: {
                      id: true,
                      name: true,
                      email: true,
                      image: true,
                    },
                  },
                },
              },
            },
          },
          topics: true,
          faqs: { orderBy: { order: "asc" } },
          mentorshipContents: {
            orderBy: { order: "asc" },
          },
        },
      });
    });

    await purgePlanSurfaces(existingPlan);
    // Sold subscriptions keep their frozen terms; say how many the edit spared.
    const activeClients = await activeClientCount(prisma, subscriptionPlanId);
    return NextResponse.json(
      {
        data: planJson(subscriptionPlan),
        activeClients,
        feasibilityWarnings: feasibility.warnings,
        notice: activeClientsNotice(activeClients),
      },
      { status: 200 },
    );
  } catch (error) {
    const refusal = planEditRefusal(error);
    if (refusal) return refusal;
    if (error instanceof PlanLengthUnitLockedError) {
      return NextResponse.json(
        { error: error.message, code: "PLAN_LENGTH_UNIT_LOCKED" },
        { status: 409 },
      );
    }
    return planRouteFailure(error, "subscription plan", "updating");
  }
}

/**
 * Sole-owner archive/restore (#1494) — a consultant stops selling a
 * subscription offering without the org-catalog bulk-archive path.
 */
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ subscriptionPlanId: string }> },
) {
  try {
    const signedIn = await requireSignedIn();
    if (!signedIn.ok) return signedIn.response;
    const { session } = signedIn;

    const { subscriptionPlanId } = await params;

    const parsedBody = await parsePlanArchiveBody(request);
    if (!parsedBody.ok) {
      return NextResponse.json(
        { error: parsedBody.error, details: parsedBody.details },
        { status: 400 },
      );
    }
    const { archived } = parsedBody;

    const found = await prisma.mentorshipPlan.findUnique({
      where: { id: subscriptionPlanId },
      include: { expertProfile: PROFILE_OWNER_SELECT },
    });
    const owned = planOwnedByUser(found, {
      noun: "subscription plan",
      verb: "update",
      userId: session.user.id,
      ownerUserId: (plan) => plan.expertProfile.userId,
    });
    if (!owned.ok) return owned.response;
    const existingPlan = owned.plan;

    if (existingPlan.organizationId) {
      return NextResponse.json(PLAN_ORG_GOVERNED_RESPONSE, { status: 403 });
    }

    const subscriptionPlan = await prisma.mentorshipPlan.update({
      where: { id: subscriptionPlanId },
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
          id: subscriptionPlan.id,
          archivedAt: subscriptionPlan.archivedAt,
        },
        message: PLAN_ARCHIVE_RESPONSE_NOTE,
      },
      { status: 200 },
    );
  } catch (error) {
    return planRouteFailure(error, "subscription plan", "archiving");
  }
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ subscriptionPlanId: string }> },
) {
  try {
    const opened = await openEdit(params, "delete");
    if (!opened.ok) return opened.response;
    const { planId: subscriptionPlanId, session } = opened;

    // #1846 CT-02 — the no-history guard rides the DELETE's WHERE inside one
    // Serializable transaction under the plan's checkout lock
    // (lib/booking/offering-delete.ts); a trial counts as history too.
    const ownedPlan = {
      id: subscriptionPlanId,
      expertProfile: { userId: session.user.id },
    };
    const subscriptionPlan = await deleteUntouchedOffering(
      "MENTORSHIP",
      subscriptionPlanId,
      async (tx) => {
        const plan = await tx.mentorshipPlan.findFirst({
          where: ownedPlan,
          include: {
            expertProfile: PARTY_PROFILE_SELECT,
            topics: true,
          },
        });
        if (!plan) return null;
        const { count } = await tx.mentorshipPlan.deleteMany({
          where: { ...ownedPlan, ...UNTOUCHED_SUBSCRIPTION_PLAN },
        });
        if (count === 0) throw new OfferingInUseError("MENTORSHIP");
        return plan;
      },
    );
    if (!subscriptionPlan) {
      return NextResponse.json(
        { error: "Subscription plan not found" },
        { status: 404 },
      );
    }

    await purgePlanSurfaces(subscriptionPlan);
    return NextResponse.json(
      { data: planJson(subscriptionPlan) },
      { status: 200 },
    );
  } catch (error) {
    const refusal = offeringDeleteRefusal(error);
    if (refusal) {
      return NextResponse.json(refusal.body, { status: refusal.status });
    }
    return planRouteFailure(error, "subscription plan", "deleting");
  }
}
