import { withPlanCurrency } from "@/lib/payments/settlement-currency";
import { readJsonBody } from "@/lib/api/parse";
import { isStaffNonParty, publicRequester } from "@/lib/booking/list-selects";
import prisma, { type Tx } from "@/lib/prisma";
import {
  blockingTrialWhere,
  TRIAL_PAIR_BLOCKING_INDEX,
} from "@/lib/trials/eligibility";
import { PaymentGateway, Prisma, TrialStatus } from "@prisma/client";
import { createApprovalPaymentIntent } from "@/lib/payments/operations/approval-payment";
import { persistTrialPayLink } from "@/lib/trials/pay-link";
import {
  bookTrialInTx,
  FreeTrialLimitError,
  lockTrialPick,
  lockTrialPickInTx,
  TrialDailyLimitError,
  TrialPairHeldError,
  TrialTimeRefusedError,
} from "@/lib/trials/book-trial";
import {
  prepareTrialScheduledNotices,
  stageTrialScheduledNotices,
  type StagedScheduleNotices,
} from "@/lib/trials/schedule-notices";
import {
  FREE_TRIAL_LIMIT_CODE,
  freeTrialLimitMessage,
} from "@/lib/trials/free-trial-limit";
import { TRIAL_WINDOW_REFUSAL_COPY } from "@/lib/trials/slot-check";
import { reportSentryError } from "@/lib/observability/report";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { flushNotificationsAfter } from "@/lib/novu/stage-then-attempt";
import { CreateTrialSchema } from "@/schemas/trials";
import { ensureLearnerProfile } from "@/lib/profiles/ensure-learner-profile";
import { requireApiAuth } from "@/lib/auth-helpers";
import { recordOperatorChange } from "@/lib/backoffice/shared-route-log";
import { resolveCallerScope } from "@/lib/api/scope/caller-scope";
import { scopeToPlanHostWhere, scopeToWhereOrgId } from "@/lib/api/scope/parse";
import { isExclusionViolation } from "@/lib/db/pg-errors";
import { isUniqueViolationOn } from "@/lib/db/unique-violation";
import { expertPublicScalars } from "@/lib/data/expert-public";
import { planSaleRefusal } from "@/lib/api/plans/visibility";
import {
  BookingRuleError,
  assertExpertVerified,
  assertPlanOnSale,
} from "@/lib/booking/booking-rule-error";
import { bookingRuleResponse } from "@/lib/booking/booking-rule-response";
import { assertRequestLeadFits } from "@/lib/booking/lead-time";
import { slotStartRefusal } from "@/lib/payments/utils/slot-validation";
import { assertWindowMatchesPlanDuration } from "@/lib/booking/slot-validation";
import { assertNotSelfBooking } from "@/lib/booking/self-booking";
import {
  assertExpertStandsInTx,
  holdOrgPlanHostInTx,
} from "@/lib/booking/expert-standing";
import { lockRequestParentsInTx } from "@/lib/booking/request-parents";
import { assertAccountTakesBookingsInTx } from "@/lib/booking/account-closing";
import {
  capacityRefusal,
  lockRequestCapInTx,
} from "@/lib/booking/request-caps";
import { apiError } from "@/lib/errors/api-error";
import { isRefusal, Refusal } from "@/lib/errors/refusal";
import {
  BookingLockUnavailableError,
  LearnerBookingBusyError,
  lockRequestCap,
  renewRequestCap,
  RequestCapBusyError,
  requestLockBudget,
  unlockRequestCap,
} from "@/utils/appointmentlock";
import {
  markParked,
  PARKED_SESSIONS_COUNT,
  parkedSessionIds,
  withParkedSessions,
} from "@/lib/booking/awaiting-decision";
import { SlotLockError } from "@/utils/errors/SlotLockError";

/**
 * GET /api/trials
 * List trial sessions with optional filters
 */
export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const expertProfileId = searchParams.get("expertProfileId");
  const learnerProfileId = searchParams.get("learnerProfileId");
  const mentorshipPlanId = searchParams.get("mentorshipPlanId");
  // An unknown or removed status is the caller's error, never a Prisma one.
  const statusParse = z
    .nativeEnum(TrialStatus)
    .nullable()
    .safeParse(searchParams.get("status"));
  if (!statusParse.success) {
    return NextResponse.json(
      { error: "Invalid trial status" },
      { status: 400 },
    );
  }
  const status = statusParse.data;
  const page = parseInt(searchParams.get("page") || "1");
  const limit = parseInt(searchParams.get("limit") || "10");
  const search = searchParams.get("search");
  const sortBy = searchParams.get("sortBy") || "requestedAt";
  const sortOrder = searchParams.get("sortOrder") || "desc";

  try {
    // #1583 D-P0-02 — fresh, ban-aware read; 401 / 403 / 503 shapes are the helper's.
    const authResult = await requireApiAuth();
    if (authResult.error) return authResult.error;
    const { session } = authResult;

    const isPrivileged =
      session.user.role === "ADMIN" || session.user.role === "STAFF";

    // #org-appts — profile ids are carried independently of the singular
    // platform role, so a dual-profile user (e.g. a host EXPERT whose
    // marketplace role is LEARNER) must see a trial whether they are its
    // learner OR its delivering expert. Trials stay B2C: this is a pure
    // ownership union, never org-scoped. When neither side is requested via an
    // explicit `?expert/learnerProfileId=`, we fall back to the union of
    // whichever profiles the caller holds (built below as an OR).
    let applyOwnershipOr = false;
    if (!isPrivileged) {
      if (!session.user.expertProfileId && !session.user.learnerProfileId) {
        return NextResponse.json(
          {
            error:
              "No expert or learner profile configured. Please complete onboarding.",
          },
          { status: 422 },
        );
      }
      // Explicit profile-id filters stay locked to the caller's own ids.
      if (expertProfileId && expertProfileId !== session.user.expertProfileId) {
        return NextResponse.json({ error: "Forbidden" }, { status: 403 });
      }
      if (
        learnerProfileId &&
        learnerProfileId !== session.user.learnerProfileId
      ) {
        return NextResponse.json({ error: "Forbidden" }, { status: 403 });
      }
      // No explicit side requested → union both identities the caller holds.
      applyOwnershipOr = !expertProfileId && !learnerProfileId;
    }

    // #674 org-scope filter. Trial.organizationId is populated by
    // the backfill — keeps Acme-context views from leaking Zeta trial
    // bookings into the expert's "Trials" tab.
    const scopeResolution = await resolveCallerScope({
      rawOrgScope: searchParams.get("orgScope"),
      user: session.user,
    });
    if (!scopeResolution.ok) return scopeResolution.response;

    // The delivering side splits on the mentorship plan's host org, like
    // every request; the learner side on the trial's own org tag.
    const scope = scopeResolution.scope;
    const delivered = (cp: string): Prisma.TrialWhereInput => ({
      expertProfileId: cp,
      mentorshipPlan: { ...scopeToPlanHostWhere(scope) },
    });
    const booked = (ce: string): Prisma.TrialWhereInput => ({
      learnerProfileId: ce,
      ...scopeToWhereOrgId(scope),
    });
    const whereClause: Prisma.TrialWhereInput = {};

    if (applyOwnershipOr) {
      // #org-appts — dual-identity union; AND-nested so it composes with the
      // search OR below without clobbering it.
      const ownershipArms: Prisma.TrialWhereInput[] = [];
      if (session.user.expertProfileId) {
        ownershipArms.push(delivered(session.user.expertProfileId));
      }
      if (session.user.learnerProfileId) {
        ownershipArms.push(booked(session.user.learnerProfileId));
      }
      whereClause.AND = [{ OR: ownershipArms }];
    } else {
      const sides: Prisma.TrialWhereInput[] = [
        ...(expertProfileId ? [delivered(expertProfileId)] : []),
        ...(learnerProfileId ? [booked(learnerProfileId)] : []),
      ];
      whereClause.AND =
        sides.length > 0 ? sides : [{ ...scopeToWhereOrgId(scope) }];
    }

    if (mentorshipPlanId) {
      whereClause.mentorshipPlanId = mentorshipPlanId;
    }

    if (status) {
      whereClause.status = status;
    }

    if (search) {
      whereClause.OR = [
        {
          learnerProfile: {
            user: { name: { contains: search, mode: "insensitive" } },
          },
        },
        {
          learnerProfile: {
            user: { email: { contains: search, mode: "insensitive" } },
          },
        },
      ];
    }

    // Dynamic orderBy mapping
    const orderByMap: Record<string, Prisma.TrialOrderByWithRelationInput> = {
      requestedAt: { requestedAt: sortOrder as "asc" | "desc" },
      status: { status: sortOrder as "asc" | "desc" },
      name: {
        learnerProfile: { user: { name: sortOrder as "asc" | "desc" } },
      },
      plan: { mentorshipPlan: { title: sortOrder as "asc" | "desc" } },
    };
    const orderBy = orderByMap[sortBy] || orderByMap.requestedAt;

    const [trials, total] = await Promise.all([
      prisma.trial.findMany({
        relationLoadStrategy: "join",
        where: whereClause,
        include: {
          learnerProfile: {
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
          expertProfile: {
            select: {
              ...expertPublicScalars,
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
          mentorshipPlan: true,
          appointment: {
            include: {
              occurrences: true,
              _count: { select: PARKED_SESSIONS_COUNT },
            },
          },
          convertedToMentorship: true,
        },
        orderBy,
        skip: (page - 1) * limit,
        take: limit,
      }),
      prisma.trial.count({ where: whereClause }),
    ]);

    // STAFF read the learner of a trial they are not a party to in the public shape.
    const parkedIds = await parkedSessionIds(
      prisma,
      trials.flatMap((t) =>
        t.appointment && t.appointment._count.occurrences > 0
          ? [t.appointment.id]
          : [],
      ),
    );
    const data = trials
      .map((trial) => {
        if (!trial.appointment) return { ...trial, appointment: null };
        const appointment = withParkedSessions(trial.appointment);
        return {
          ...trial,
          appointment: {
            ...appointment,
            occurrences: appointment.occurrences.map((o) =>
              markParked(o, parkedIds),
            ),
          },
        };
      })
      .map((trial) =>
        isStaffNonParty(
          session.user.role,
          trial.learnerProfileId === session.user.learnerProfileId ||
            trial.expertProfileId === session.user.expertProfileId,
        )
          ? {
              ...trial,
              learnerProfile: publicRequester(trial.learnerProfile),
            }
          : trial,
      );
    return NextResponse.json({
      data: data.map(withPlanCurrency),
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (error) {
    reportSentryError(error, {
      subsystem: "trials",
      op: "GET /api/trials",
      expected: false,
    });
    return NextResponse.json(
      { error: "An error occurred while fetching trial sessions" },
      { status: 500 },
    );
  }
}

/**
 * POST /api/trials
 * Request a new trial session
 */
/** A paused expert takes no new 1:1 booking or trial. */
const expertPausedError = () =>
  new BookingRuleError(
    "NOT_ACCEPTING_BOOKINGS",
    "This expert is not taking new 1:1 bookings or trials right now. Pick another expert, or try again later.",
  );

const ORG_LEARNER_REQUIRED_MESSAGE =
  "Only learners in an organisation can link a trial to it. Request the trial without the organisation.";

/** Whether `userId` is an ACTIVE learner of the organisation: the only membership that tags a trial with it. */
async function isActiveOrgLearner(
  db: Pick<Tx, "orgMembership">,
  organizationId: string,
  userId: string,
): Promise<boolean> {
  const membership = await db.orgMembership.findFirst({
    where: { organizationId, userId, status: "ACTIVE", persona: "LEARNER" },
    select: { id: true },
  });
  return Boolean(membership);
}

export async function POST(request: NextRequest) {
  try {
    const authResult = await requireApiAuth({ onboarded: true });
    if (authResult.error) return authResult.error;
    const { session } = authResult;

    const read = await readJsonBody(request);
    if (read.error) return read.error;
    const body = read.body;
    const result = CreateTrialSchema.safeParse(body);
    if (!result.success) {
      return NextResponse.json(
        {
          error: "Validation failed",
          code: "VALIDATION_FAILED",
          details: result.error.issues,
        },
        { status: 400 },
      );
    }
    const {
      learnerProfileId: namedLearnerProfileId,
      expertProfileId,
      mentorshipPlanId,
      notes,
      acceptSeatClash,
      organizationId,
      slot,
    } = result.data;

    const isPrivileged =
      session.user.role === "ADMIN" || session.user.role === "STAFF";
    // A back-office account holds no learner profile, so it names the learner.
    if (isPrivileged && namedLearnerProfileId === undefined) {
      return NextResponse.json(
        { error: "Name the learner profile", code: "VALIDATION_FAILED" },
        { status: 400 },
      );
    }
    // Any other account takes a trial as a learner, with its own learner profile.
    if (
      !isPrivileged &&
      namedLearnerProfileId !== undefined &&
      session.user.learnerProfileId !== namedLearnerProfileId
    ) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    const mentorshipPlan = await prisma.mentorshipPlan.findUnique({
      where: { id: mentorshipPlanId },
      include: {
        expertProfile: {
          select: {
            id: true,
            isAcceptingRequests: true,
            maxOpenRequests: true,
            verificationStatus: true,
            deletedAt: true,
            user: { select: { id: true, name: true } },
          },
        },
      },
    });

    // A soft-deleted expert's plan answers as missing, as checkout does.
    if (!mentorshipPlan || mentorshipPlan.expertProfile.deletedAt) {
      return NextResponse.json(
        { error: "Mentorship plan not found" },
        { status: 404 },
      );
    }

    if (mentorshipPlan.expertProfileId !== expertProfileId) {
      return NextResponse.json(
        { error: "Mentorship plan does not belong to this expert" },
        { status: 400 },
      );
    }

    try {
      assertNotSelfBooking(session.user.expertProfileId, mentorshipPlan);
    } catch (error) {
      return apiError({ tag: "[trials.POST]", error });
    }

    // #1527 Q4 — a DRAFT plan takes no new trial requests.
    if (planSaleRefusal(mentorshipPlan)) {
      return NextResponse.json(
        {
          error: "This plan isn't available to book right now.",
          code: "PLAN_NOT_PUBLISHED",
        },
        { status: 409 },
      );
    }

    // Checkout's sale gates: a verified expert, a plan on sale to this buyer.
    try {
      assertExpertVerified(mentorshipPlan.expertProfile, "This trial");
      assertPlanOnSale(mentorshipPlan, "This trial", organizationId);
    } catch (error) {
      if (error instanceof BookingRuleError) return bookingRuleResponse(error);
      if (isRefusal(error)) return apiError({ tag: "[trials.POST]", error });
      throw error;
    }

    // A paused expert takes no new booking, a trial included.
    if (mentorshipPlan.expertProfile.isAcceptingRequests === false) {
      return bookingRuleResponse(expertPausedError());
    }

    if (!mentorshipPlan.trialEnabled) {
      return NextResponse.json(
        { error: "A trial is not available for this plan" },
        { status: 400 },
      );
    }

    // A paid trial holds its time until the capture confirms it; a free one
    // is confirmed with this request.
    const isPaidTrial = Number(mentorshipPlan.trialPricePaise ?? 0) > 0;
    const startsAt = new Date(slot.startsAt);
    const endsAt = new Date(slot.endsAt);
    try {
      assertWindowMatchesPlanDuration(
        { trialDurationMinutes: mentorshipPlan.trialDurationMinutes },
        startsAt,
        endsAt,
      );
      assertRequestLeadFits(mentorshipPlan.trialPricePaise ?? 0, startsAt);
    } catch (error) {
      if (error instanceof BookingRuleError) return bookingRuleResponse(error);
      throw error;
    }
    // The 1:1 edge every buyer door shares: the half-hour grid and the booking horizon.
    const edge = slotStartRefusal(startsAt);
    if (edge) {
      return NextResponse.json(
        { error: edge.message, code: edge.code },
        { status: 400 },
      );
    }

    // Enterprise: if the caller passed `organizationId`, verify they're
    // an ACTIVE LEARNER member of that org before any profile is created or
    // attribution stamped. This is org-tagging for analytics (conversion-rate
    // per org) — never a payment claim. Silently
    // dropping the field on membership mismatch would let a curious
    // user forge org-tagged trial attribution; we return 403 instead so
    // the client bug becomes obvious. `findFirst` with `userId`
    // resolves against the BetterAuth User id on the session.
    let resolvedOrgId: string | null = null;
    if (organizationId) {
      if (
        !(await isActiveOrgLearner(prisma, organizationId, session.user.id))
      ) {
        return NextResponse.json(
          { error: ORG_LEARNER_REQUIRED_MESSAGE, code: "ORG_LEARNER_REQUIRED" },
          { status: 403 },
        );
      }
      resolvedOrgId = organizationId;
    }

    // Every plan gate has passed: a first booking creates the caller's learner profile.
    const learnerProfileId =
      namedLearnerProfileId ??
      (await ensureLearnerProfile(prisma, session.user.id));

    // An earlier ended trial stays as it is; only one that holds the pair refuses.
    const blockingTrial = await prisma.trial.findFirst({
      where: blockingTrialWhere({
        learnerProfileId,
        expertProfileId,
      }),
      orderBy: { requestedAt: "desc" },
      select: { id: true },
    });
    if (blockingTrial) {
      return NextResponse.json(
        {
          error: "You have already requested a trial with this expert",
          code: "TRIAL_ALREADY_REQUESTED",
        },
        { status: 409 },
      );
    }

    // Get learner info for activity log
    const learnerProfile = await prisma.learnerProfile.findUnique({
      where: { id: learnerProfileId },
      include: {
        user: {
          select: {
            id: true,
            name: true,
            image: true,
          },
        },
      },
    });

    if (!learnerProfile) {
      return NextResponse.json(
        { error: "Learner profile not found" },
        { status: 404 },
      );
    }

    const learnerUserId = learnerProfile.user.id;
    const expertUserId = mentorshipPlan.expertProfile.user.id;
    // An expert taking a trial with another expert is busy on their own calendar too.
    const buyerExpertProfile = await prisma.expertProfile.findUnique({
      where: { userId: learnerUserId },
      select: { id: true },
    });

    // Lock order: the expert's request cap (its count and the insert run
    // under it), then the learner, then the slot atoms — checkout's order.
    // A rival request for the pair that passed the read above is refused by
    // the in-transaction recheck or the pair index, with the same 409.
    // One deadline for all three tiers: a wait on one is not available to the next.
    const lockBudget = requestLockBudget();
    let capLock: Awaited<ReturnType<typeof lockRequestCap>>;
    try {
      capLock = await lockRequestCap(expertProfileId, undefined, lockBudget);
    } catch (error) {
      if (error instanceof RequestCapBusyError) {
        return NextResponse.json(
          {
            error: error.message,
            code: error.code,
            retryAfter: error.retryAfterSeconds,
          },
          { status: error.httpStatus },
        );
      }
      if (error instanceof BookingLockUnavailableError) {
        return NextResponse.json(
          { error: error.message },
          { status: error.httpStatus },
        );
      }
      throw error;
    }
    let trial;
    let staged: StagedScheduleNotices | null = null;
    try {
      const release = await lockTrialPick({
        learnerUserId,
        expertProfileId,
        buyerExpertProfileId: buyerExpertProfile?.id,
        startsAt,
        endsAt,
        lockBudget,
      });
      try {
        // Read and rendered before the transaction: a free trial stages only its rows.
        const prepared = isPaidTrial
          ? null
          : await prepareTrialScheduledNotices({
              learnerUserId,
              expertUserId,
              learnerName: learnerProfile.user.name || "User",
              expertName: mentorshipPlan.expertProfile.user.name || "Expert",
              planTitle: mentorshipPlan.title,
              startsAt,
            });
        // Re-armed for this one attempt; a lease that is no longer ours writes nothing.
        await renewRequestCap(capLock);
        const booked = await prisma
          .$transaction(
            async (tx) => {
              await lockTrialPickInTx(tx, {
                learnerUserId,
                expertProfileId,
                buyerExpertProfileId: buyerExpertProfile?.id,
                startsAt,
                endsAt,
              });
              // Waits for any other request to this expert to commit its count.
              await lockRequestCapInTx(tx, expertProfileId);
              // The rows the inserts reference, so no foreign-key wait comes after the decision time.
              await lockRequestParentsInTx(tx, {
                userIds: [learnerUserId, expertUserId],
                learnerProfileId,
                organizationId: resolvedOrgId,
                plan: { kind: "MENTORSHIP", id: mentorshipPlanId },
              });
              await assertAccountTakesBookingsInTx(tx, learnerUserId);
              await holdOrgPlanHostInTx(tx, mentorshipPlan, "This trial");
              // Read under a share lock, so a reject that lands meanwhile waits for this write.
              const standing = await assertExpertStandsInTx(
                tx,
                expertProfileId,
                "This trial",
              );
              // The pause and the cap are the locked row's: a change committed
              // while this request waited for its locks decides.
              const settings = standing ?? mentorshipPlan.expertProfile;
              if (settings.isAcceptingRequests === false) {
                throw expertPausedError();
              }
              // The membership as it stands with the organisation's row held and every lock wait over.
              if (
                resolvedOrgId &&
                !(await isActiveOrgLearner(tx, resolvedOrgId, session.user.id))
              ) {
                throw new Refusal({
                  code: "ORG_LEARNER_REQUIRED",
                  httpStatus: 403,
                  userMessage: ORG_LEARNER_REQUIRED_MESSAGE,
                });
              }
              // The lead, the cap and the pay deadline are decided at one time, once every lock wait is over.
              const decidedAt = new Date();
              assertRequestLeadFits(
                mentorshipPlan.trialPricePaise ?? 0,
                startsAt,
                decidedAt,
              );
              const atCapacity = await capacityRefusal(
                tx,
                {
                  id: expertProfileId,
                  maxOpenRequests: settings.maxOpenRequests,
                },
                decidedAt,
              );
              if (atCapacity) {
                throw new Refusal({
                  code: atCapacity.code,
                  userMessage: atCapacity.message,
                });
              }
              const created = await bookTrialInTx(tx, {
                learnerProfileId,
                expertProfileId,
                mentorshipPlanId,
                notes,
                organizationId: resolvedOrgId,
                learnerUserId,
                expertUserId,
                paid: isPaidTrial,
                agreedPricePaise: mentorshipPlan.trialPricePaise,
                startsAt,
                endsAt,
                // Only the learner can confirm their own overlap.
                acceptSeatClash:
                  acceptSeatClash === true && session.user.id === learnerUserId,
                now: decidedAt,
              });
              await recordOperatorChange(tx, session.user, {
                surface: "appointments.manage",
                action: "trial.book",
                targetKind: "Trial",
                targetId: created.id,
                after: {
                  learnerProfileId,
                  expertProfileId,
                  mentorshipPlanId,
                  startsAt: startsAt.toISOString(),
                  paid: isPaidTrial,
                },
              });
              // The confirmation notices commit with the booking.
              const notices = prepared
                ? await stageTrialScheduledNotices(tx, created.id, prepared)
                : null;
              return { created, notices };
            },
            { maxWait: 10_000, timeout: 15_000 },
          )
          .catch((error: unknown) => {
            if (
              error instanceof TrialPairHeldError ||
              isUniqueViolationOn(error, TRIAL_PAIR_BLOCKING_INDEX)
            ) {
              return null;
            }
            throw error;
          });
        trial = booked?.created ?? null;
        staged = booked?.notices ?? null;
      } finally {
        await release();
      }
    } catch (error) {
      if (isRefusal(error)) return apiError({ tag: "[trials.POST]", error });
      if (error instanceof BookingRuleError) return bookingRuleResponse(error);
      if (error instanceof FreeTrialLimitError) {
        return NextResponse.json(
          {
            error: freeTrialLimitMessage(error.againAt, session.user.timezone),
            code: FREE_TRIAL_LIMIT_CODE,
            retryAt: error.againAt.toISOString(),
          },
          { status: 409 },
        );
      }
      if (error instanceof TrialDailyLimitError) {
        const retryAfter = Math.max(
          1,
          Math.ceil((error.retryAt.getTime() - Date.now()) / 1000),
        );
        return NextResponse.json(
          {
            error: error.message,
            code: "RATE_LIMITED",
            retryAfterSeconds: retryAfter,
            retryAt: error.retryAt.toISOString(),
          },
          {
            status: 429,
            headers: {
              "X-RateLimit-Remaining": "0",
              "Retry-After": String(retryAfter),
            },
          },
        );
      }
      if (error instanceof TrialTimeRefusedError) {
        return NextResponse.json(
          { error: error.message, code: error.code },
          { status: error.httpStatus },
        );
      }
      // A confirmed session that met another at the database is the same lost race.
      if (isExclusionViolation(error)) {
        return NextResponse.json(
          {
            error: TRIAL_WINDOW_REFUSAL_COPY.SLOT_TAKEN,
            code: "SLOT_TAKEN",
          },
          { status: 409 },
        );
      }
      // The buyer's own key is held or out of time, or the cap lease was lost.
      if (
        error instanceof LearnerBookingBusyError ||
        error instanceof RequestCapBusyError
      ) {
        return NextResponse.json(
          {
            error: error.message,
            code: error.code,
            retryAfter: error.retryAfterSeconds,
          },
          { status: error.httpStatus },
        );
      }
      if (error instanceof SlotLockError) {
        return NextResponse.json(
          {
            error:
              "Someone else is booking that time right now. Pick another time or try again.",
            code: "SLOT_BUSY",
          },
          { status: 423 },
        );
      }
      if (error instanceof BookingLockUnavailableError) {
        return NextResponse.json(
          { error: error.message },
          { status: error.httpStatus },
        );
      }
      throw error;
    } finally {
      await unlockRequestCap(capLock);
    }

    if (!trial) {
      return NextResponse.json(
        {
          error: "You have already requested a trial with this expert",
          code: "TRIAL_ALREADY_REQUESTED",
        },
        { status: 409 },
      );
    }

    if (staged) {
      await flushNotificationsAfter(
        {
          bells: staged.bells,
          emails: [
            { list: staged.emails, emailType: "TRIAL_SESSION_SCHEDULED" },
          ],
        },
        "trials.booked",
      );
    }

    // Minted AFTER the commit (a gateway call never sits in a transaction);
    // a failed mint leaves the hold AWAITING_PAYMENT and the checkout page
    // re-mints while the pay window is open.
    const checkoutUrl = isPaidTrial
      ? await mintTrialRequestOrder(trial.id, trial.appointmentId, {
          userId: learnerUserId,
          planId: mentorshipPlanId,
        })
      : null;

    return NextResponse.json(
      { data: withPlanCurrency(trial), checkoutUrl },
      { status: 201 },
    );
  } catch (error) {
    reportSentryError(error, {
      subsystem: "trials",
      op: "POST /api/trials",
      expected: false,
    });
    return NextResponse.json(
      { error: "An error occurred while creating trial session" },
      { status: 500 },
    );
  }
}

/**
 * The paid trial's order, minted against the appointment that holds its
 * picked time and persisted as the pay page; the response hands the buyer the
 * branded trial checkout. Never throws: a lost mint is re-minted there.
 */
async function mintTrialRequestOrder(
  trialId: string,
  appointmentId: string,
  args: { userId: string; planId: string },
): Promise<string> {
  const checkoutPath = `/checkout/plans/trial/${trialId}`;
  try {
    const intent = await createApprovalPaymentIntent({
      userId: args.userId,
      appointmentType: "TRIAL",
      trialId,
      appointmentId,
      planId: args.planId,
      // #1165 — trial mints pin the KYC'd primary gateway.
      paymentGateway: PaymentGateway.RAZORPAY,
    });
    await persistTrialPayLink({
      trialId,
      paymentIntentId: intent.paymentIntentId,
      paymentId: intent.paymentId,
      checkoutUrl: intent.checkoutUrl,
    });
  } catch (error) {
    reportSentryError(error, {
      subsystem: "trials",
      op: "trial-request-mint",
      extra: { trialId },
    });
  }
  return checkoutPath;
}
