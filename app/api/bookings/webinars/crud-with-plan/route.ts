import {
  withPlanCurrency,
  withSettlementCurrency,
} from "@/lib/payments/settlement-currency";
import { readJsonBody } from "@/lib/api/parse";
import { PROFILE_OWNER_SELECT } from "@/lib/booking/list-selects";
import * as Sentry from "@sentry/nextjs";
import { withSerializableRetry } from "@/lib/db/serializable-retry";
import {
  BookingLockUnavailableError,
  EventCheckoutBusyError,
  EventCheckoutLockUnavailableError,
  withEventCheckoutLock,
} from "@/utils/appointmentlock";
import {
  acceptedCohostProfileIds,
  assertBatchCoversSessions,
  hostBatchEntries,
  lockHostBatchInTx,
  lockPlanForMove,
  withHostSlotBatch,
} from "@/lib/booking/host-slot-batch";
import prisma from "@/lib/prisma";
import {
  assertGroupEditPrice,
  minSeatsRefusal,
} from "@/lib/api/plans/group-plan-edit";
import { planEditRefusal } from "@/lib/api/plans/plan-edit-guard";
import { assertScreenShareNotLowered } from "@/lib/api/plans/screen-share";
import { assertPlanPriceWithinBounds } from "@/lib/payments/pricing/price-bounds";
import { orgPlanEditRefusal } from "@/lib/enterprise/membership-guards";
import { recordParticipants } from "@/lib/booking/participants";
import {
  expireEventWaitlistForPlan,
  finishSeatOpenedNotices,
  stageSeatOpenedNotices,
  type StagedSeatOpened,
} from "@/lib/booking/event-waitlist";
import { scheduleAfter } from "@/lib/api/after-safe";
import { markChatDirty } from "@/lib/stream/chat-channel/dirty-mark";
import { scheduleChatPass } from "@/lib/stream/chat-channel/after-commit";
import { seatHoldingParticipant } from "@/utils/scheduling-engine/occupancyPolicy";
import { refuseForeignProfileReassignment } from "@/lib/api/plans/profile-reassignment";
import { faqCreateNested, faqReplaceNested } from "@/lib/api/plans/content";
import {
  recordOrgOfferingInTx,
  resolveOfferingOwner,
} from "@/lib/api/plans/offering-owner";
import { NextRequest, NextResponse } from "next/server";
import { eventEndOf, eventTimeRefusal } from "@/lib/booking/event-time-rules";
import { z } from "zod";
import { WebinarPlanBodySchema } from "@/schemas/plans";
import { editorStatusOrRefusal } from "@/lib/api/plans/event-status";
import { EventEditorStatusSchema } from "@/schemas/event-instance";
import { Prisma } from "@prisma/client";
import {
  EVENT_PUBLISHABLE_FROM,
  transitionWebinarEvent,
} from "@/lib/booking/transitions";
import { IllegalTransitionError } from "@/lib/enterprise/transitions";
import { findOrCreateTopics, transformNestedPlanTopics } from "@/lib/topics";
import { checkExpertVerification } from "@/lib/verification";
import { countWebinarParticipants } from "@/lib/payments/utils/participants";
import {
  CapacityBelowEnrollmentError,
  capacityBelowRegisteredMessage,
  capacityOverrideFor,
  effectiveMaxParticipants,
} from "@/lib/events/capacity";
import {
  assertCollaboratorsAvailableForWindows,
  assertExpertAvailableForWindows,
  CollaboratorUnavailableError,
  ExpertScheduleConflictError,
} from "@/lib/collaborators/availability";
import { BookingRuleError } from "@/lib/booking/booking-rule-error";
import {
  assertEditorTimesFree,
  assertStillDraft,
  releaseDraftSessions,
  hasLearnerSeat,
} from "@/lib/booking/editor-event-times";
import { isExclusionViolation } from "@/lib/db/pg-errors";
import {
  ScheduleLockedError,
  WEBINAR_TIME_LOCKED_MESSAGE,
} from "@/lib/events/schedule-lock";
import {
  buildOccurrence,
  replaceOccurrence,
} from "@/lib/appointments/occurrences";
import {
  isDeadOccurrence,
  liveOccurrenceWhere,
} from "@/lib/appointments/occurrences";

/**
 * Nested include for "what is the current live run?".
 *
 * Ordering by `startsAt` alone is not enough: the learner reschedule route
 * leaves replaced atoms in place as `RESCHEDULED`, so `[0]` becomes the *old*
 * earlier dead row. Duration-only planner edits then rewrote the live run back
 * onto the cancelled time. Filter at the query (and again with `isDeadOccurrence`
 * when reading already-loaded arrays) so runStart/runEnd are always live.
 *
 * `completionStatus` is `OccurrenceCompletionStatus @default(SCHEDULED)` — never
 * NULL — so a plain `notIn` is enough (SQL's NULL/`NOT IN` caveat does not
 * apply). `satisfies` keeps the hoisted literal contextually typed as
 * Prisma's nested-args shape; without it `notIn: string[]` widens and poisons
 * the whole webinar include inference.
 */
const LIVE_SLOTS_INCLUDE = {
  orderBy: { startsAt: "asc" as const },
  where: {
    deletedAt: null,
    completionStatus: { notIn: ["CANCELLED", "RESCHEDULED"] },
  },
} satisfies Prisma.Appointment$occurrencesArgs;

import { getSession } from "@/lib/auth-server";
import { refundWindowHoursSchema } from "@/lib/booking/refund-window";
import { purgePlanSurfaces } from "@/lib/data/public-cache";
import { patchOf } from "@/schemas/common/patch";
// Schema for POST request body based on WebinarPlanBodySchema
// Topics are now accepted as names (strings) - API handles finding/creating
const PostWebinarWithPlanBodySchema = WebinarPlanBodySchema.omit({
  expertProfile: true,
  topics: true,
  scheduledAt: true,
}).extend({
  expertProfileId: z.string().min(1, "Expert profile ID is required"),
  // An organisation's catalog manager creates the plan for the organisation.
  organizationId: z.string().min(1).optional(),
  // #1780 row 2 — the plan's free-cancellation window (24–168 h).
  refundWindowHours: refundWindowHoursSchema,
  // Topics as names - API will find or create them
  topics: z
    .array(z.string().min(1, "Topic name cannot be empty"))
    .min(1, "At least one topic is required"),
  scheduledAt: z
    .string()
    .optional()
    .nullable()
    .refine((val) => !val || !isNaN(Date.parse(val)), {
      message: "Invalid date format for scheduledAt",
    }),
  // Create saves a draft or publishes; every other status is server-written.
  status: EventEditorStatusSchema.optional().default("SCHEDULED"),
});

// Schema for PATCH request body
const PatchWebinarWithPlanBodySchema = patchOf(
  PostWebinarWithPlanBodySchema.omit({ topics: true, organizationId: true }),
).extend({
  id: z.string().min(1, "Webinar Plan ID is required for update"),
  webinarId: z.string().optional().nullable(),
  topics: z.array(z.string()).optional(),
  status: z.unknown().optional(),
});

/**
 * Creates a WebinarPlan along with an optional scheduled or draft Webinar instance and its session occurrence.
 */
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
    console.log(
      "Received webinar creation request body:",
      JSON.stringify(body, null, 2),
    );

    // Verification check - expert must be verified to create webinars
    if (body.expertProfileId) {
      const verification = await checkExpertVerification(body.expertProfileId);
      if (!verification.isVerified) {
        return NextResponse.json(
          {
            error: "Verification required",
            message: verification.message,
            verificationStatus: verification.status,
          },
          { status: 403 },
        );
      }
    }

    // --- Zod Validation ---
    const validationResult = PostWebinarWithPlanBodySchema.safeParse(body);
    if (!validationResult.success) {
      console.error("Validation Error (POST):", validationResult.error.issues);
      return NextResponse.json(
        { error: "Invalid input", details: validationResult.error.issues },
        { status: 400 },
      );
    }

    const validatedData = validationResult.data;
    const {
      title,
      description,
      durationInHours,
      pricePaise,
      maxParticipants,
      refundWindowHours,
      language,
      level,
      prerequisites,
      materialProvided,
      learningOutcomes,
      subtitle,
      targetAudience,
      whatsIncluded,
      faqs,
      expertProfileId,
      organizationId,
      topics: topicNames,
      scheduledAt,
      status,
      certificateProvided,
      waitlistEnabled,
      waitlistMax,
      recordingEnabled,
      screenShare,
      minSeats,
      shareRecordingsWithAllAttendees,
    } = validatedData;

    const resolved = await resolveOfferingOwner({
      noun: "webinars",
      expertProfileId,
      organizationId,
      sessionUserId: session.user.id,
    });
    if (resolved.error) return resolved.error;
    const { owner } = resolved;

    const minSeatsRefused = minSeatsRefusal(minSeats, maxParticipants);
    if (minSeatsRefused) return minSeatsRefused;
    assertPlanPriceWithinBounds({
      kind: "WEBINAR",
      pricePaise,
      durationInHours,
      screenShare,
    });

    // Find or create topics by name
    const topicIds = await findOrCreateTopics(topicNames);

    console.log("Validated fields:", {
      title,
      durationInHours,
      pricePaise,
      maxParticipants,
      expertProfileId,
      scheduledAt,
      topicNames,
      status,
    });

    // Calculate end time using validated data if scheduledAt is provided
    let startTime: Date | undefined = undefined;
    let endTime: Date | undefined = undefined;

    if (scheduledAt) {
      // Zod refine ensures parseable date if scheduledAt is a string
      const parsedStartTime = new Date(scheduledAt);
      if (!isNaN(parsedStartTime.getTime())) {
        const timeRefusal = eventTimeRefusal(parsedStartTime, "create");
        if (timeRefusal) {
          return NextResponse.json(
            { error: timeRefusal.message, code: timeRefusal.code },
            { status: 400 },
          );
        }
        startTime = parsedStartTime;
        endTime = eventEndOf(startTime, durationInHours * 60);
      } else {
        // Was a silent skip: startTime stayed undefined, the nested appointment
        // create was replaced with `undefined`, and the result was a published
        // webinar with no session and nothing to join. A time that does not
        // parse is bad input, not a reason to ship a broken offering.
        return NextResponse.json(
          {
            error:
              "The scheduled time could not be read. Please pick the date and time again.",
            code: "INVALID_SCHEDULED_AT",
          },
          { status: 400 },
        );
      }
    } else {
      console.log(
        "No scheduledAt provided. Webinar will be created as a DRAFT with no session yet.",
      );
      // startTime and endTime remain undefined — the webinar is created in
      // DRAFT and cannot be published until a session exists.
    }

    // A webinar with no session is authored, not live. DRAFT keeps it off the
    // marketplace and out of the detail pages for everyone but its owner.
    const initialStatus = startTime ? "SCHEDULED" : "DRAFT";

    // A scheduled webinar makes the host busy: hold its slot atoms across the commit.
    const hostWindows =
      startTime && endTime && initialStatus === "SCHEDULED"
        ? [{ startsAt: startTime, endsAt: endTime }]
        : [];
    // Create webinar plan, instance, and appointment in a transaction
    const result = await withHostSlotBatch(
      hostBatchEntries([expertProfileId], hostWindows),
      (renewHostBatch) =>
        withSerializableRetry(async () => {
          // Re-armed ahead of each attempt, outside the transaction: a lost grant writes nothing.
          await renewHostBatch();
          return prisma.$transaction(
            async (tx) => {
              await lockHostBatchInTx(
                tx,
                hostBatchEntries([expertProfileId], hostWindows),
              );
              // Topics are already created/found by findOrCreateTopics, no verification needed

              // 1. Create the webinar plan using validated data
              console.log("Creating webinar plan with validated data:", {
                title,
                description,
                durationInHours,
                pricePaise,
                maxParticipants,
                expertProfileId,
                topicIds,
              });

              const webinarPlan = await tx.webinarPlan.create({
                data: {
                  // Spread validated plan fields
                  title,
                  description,
                  durationInHours,
                  pricePaise,
                  maxParticipants,
                  refundWindowHours,
                  language,
                  level,
                  prerequisites,
                  materialProvided,
                  learningOutcomes,
                  subtitle,
                  targetAudience,
                  whatsIncluded,
                  faqs: faqCreateNested(faqs),
                  certificateProvided,
                  waitlistEnabled,
                  waitlistMax,
                  recordingEnabled,
                  screenShare,
                  minSeats,
                  shareRecordingsWithAllAttendees,
                  expertProfile: { connect: { id: expertProfileId } },
                  ...owner.planOwnership,
                  topics:
                    topicIds.length > 0
                      ? { connect: topicIds.map((id: string) => ({ id })) }
                      : undefined,
                },
                include: {
                  expertProfile: PROFILE_OWNER_SELECT,
                  topics: true,
                  faqs: { orderBy: { order: "asc" } },
                },
              });

              await recordOrgOfferingInTx(
                tx,
                owner,
                "WEBINAR",
                webinarPlan,
                expertProfileId,
                hostWindows,
              );

              console.log("Created webinar plan:", {
                id: webinarPlan.id,
                title: webinarPlan.title,
                topicsCount: webinarPlan.topics.length,
              });

              // 2. Create the webinar instance using validated data
              console.log(
                "Creating webinar instance with plan ID:",
                webinarPlan.id,
              );

              const effectiveStatus =
                initialStatus === "DRAFT" ? "DRAFT" : status;

              // A draft holds its session as a published webinar does.
              await assertEditorTimesFree(tx, {
                planType: "WEBINAR",
                planId: webinarPlan.id,
                host: {
                  profileId: expertProfileId,
                  userId: owner.hostUserId,
                  namedAs: owner.hostNamedAs,
                },
                windows: hostWindows,
              });

              const webinar = await tx.webinar.create({
                data: {
                  // A session-less webinar is authored, not live — see initialStatus.
                  // The client cannot promote it past DRAFT by sending a status.
                  status: effectiveStatus,
                  webinarPlan: { connect: { id: webinarPlan.id } },
                  // Create the appointment at the same time
                  // Ensure startTime and endTime are valid before creating appointment
                  appointment:
                    startTime && endTime
                      ? {
                          // One confirmed occurrence with the real end, as the
                          // allocator writes it for a draft too.
                          create: {
                            appointmentType: "WEBINAR",
                            occurrences: {
                              create: buildOccurrence({
                                startsAt: startTime,
                                durationInHours,
                                expertProfileId,
                              }),
                            },
                          },
                        }
                      : undefined, // Don't create appointment if no valid scheduledAt
                },
                include: {
                  webinarPlan: {
                    include: {
                      expertProfile: PROFILE_OWNER_SELECT,
                      topics: true,
                    },
                  },
                  appointment: {
                    include: {
                      occurrences: true,
                    },
                  },
                },
              });

              // #1554 — the roster is AppointmentParticipant; the planner seats the
              // expert on the wrapper exactly as the allocator does, or the
              // reconcile sweep reads every planner-scheduled webinar as drift.
              if (webinar.appointment) {
                await recordParticipants(
                  tx,
                  webinar.appointment.id,
                  [{ userId: owner.hostUserId, role: "EXPERT" }],
                  { status: "CONFIRMED" },
                );
              }

              console.log("Created webinar instance:", {
                id: webinar.id,
                planId: webinar.webinarPlanId,
                appointmentId: webinar.appointment?.id,
                hasSlots: (webinar.appointment?.occurrences?.length ?? 0) > 0,
              });

              // A session scheduled or moved without a transition: the plan's event and team chats recompute their dates.
              await markChatDirty(tx, [
                { scope: "WEBINAR_PLAN", scopeId: webinarPlan.id },
              ]);
              return { webinarPlan, webinar };
            },
            {
              timeout: 10000, // 10 second timeout
              maxWait: 5000, // 5 second max wait
              isolationLevel: "Serializable", // Highest isolation level
            },
          );
        }),
    );

    console.log("Transaction completed successfully. Returning webinar data.");
    await scheduleChatPass("WEBINAR_PLAN", result.webinarPlan.id);
    await purgePlanSurfaces(result.webinarPlan);
    // Transform topics to strings in response
    const transformedWebinar = transformNestedPlanTopics(
      result.webinar,
      "webinarPlan",
    );
    return NextResponse.json(
      { data: withPlanCurrency(transformedWebinar) },
      { status: 201 },
    );
  } catch (error) {
    const refusal = planEditRefusal(error);
    if (refusal) return refusal;
    // --- Zod Error Handling ---
    if (error instanceof z.ZodError) {
      console.error("Validation Error (POST Catch):", error.issues);
      return NextResponse.json(
        { error: "Invalid input", details: error.issues },
        { status: 400 },
      );
    }
    // --- End Zod Error Handling ---

    // AE-2 (#784) — co-host clash is a conflict, not a server error.
    if (error instanceof CollaboratorUnavailableError) {
      return NextResponse.json({ error: error.message }, { status: 409 });
    }
    // A time the editor may not write: the sentence names it and who is busy.
    if (error instanceof BookingRuleError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.httpStatus },
      );
    }
    // Lock outcomes are structured answers, never a 500.
    if (
      error instanceof EventCheckoutBusyError ||
      error instanceof EventCheckoutLockUnavailableError ||
      error instanceof BookingLockUnavailableError
    ) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.httpStatus },
      );
    }
    // #2010 — host overlap against live hold / co-host commitment / session → 409.
    if (error instanceof ExpertScheduleConflictError) {
      return NextResponse.json({ error: error.message }, { status: 409 });
    }
    // #784 — owner now denormalized onto group-event slots, so a scheduling
    // overlap trips occurrence_no_confirmed_overlap (23P01): that's a conflict, not 500.
    if (isExclusionViolation(error)) {
      return NextResponse.json(
        {
          error:
            "That time conflicts with another confirmed session on your calendar.",
        },
        { status: 409 },
      );
    }

    console.error("Error creating webinar with plan:", error);

    // If error indicates topics don't exist, handle specifically
    if (
      error instanceof Error &&
      error.message.includes("The following topic IDs do not exist:") // More specific check
    ) {
      return NextResponse.json(
        { error: `Invalid topics provided: ${error.message}` },
        { status: 400 },
      );
    }

    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "bookings" } },
    );
    return NextResponse.json(
      { error: "An error occurred while creating the webinar" },
      { status: 500 },
    );
  }
}

/**
 * Updates a WebinarPlan and its associated Webinar instance, enforcing host and collaborator availability on schedule, publication, or owner changes.
 */
export async function PATCH(request: NextRequest) {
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
    console.log(
      "Received webinar update request body:",
      JSON.stringify(body, null, 2),
    );

    // --- Zod Validation ---
    const validationResult = PatchWebinarWithPlanBodySchema.safeParse(body);
    if (!validationResult.success) {
      console.error("Validation Error (PATCH):", validationResult.error.issues);
      return NextResponse.json(
        { error: "Invalid input", details: validationResult.error.issues },
        { status: 400 },
      );
    }

    const validatedData = validationResult.data;
    // The editor only saves a draft or publishes; cancellation owns refunds.
    const status = editorStatusOrRefusal(validatedData.status, "webinar");
    if (status instanceof NextResponse) return status;
    const {
      id, // Webinar plan ID (required)
      webinarId, // Webinar instance ID (optional)
      // Optional fields from validated data
      title,
      description,
      durationInHours,
      pricePaise,
      maxParticipants,
      refundWindowHours,
      language,
      level,
      prerequisites,
      materialProvided,
      learningOutcomes,
      subtitle,
      targetAudience,
      whatsIncluded,
      faqs,
      expertProfileId,
      topics: topicNames,
      scheduledAt,
      certificateProvided,
      waitlistEnabled,
      waitlistMax,
      recordingEnabled,
      screenShare,
      minSeats,
      shareRecordingsWithAllAttendees,
    } = validatedData;

    console.log("Validated fields for update:", {
      id,
      webinarId,
      title,
      durationInHours,
      topics: topicNames ? `[${topicNames.length} topics]` : "undefined",
      status,
      scheduledAt,
    });

    // Remove old manual validation
    // if (!id) { ... } // Handled by Zod
    // if (!title || !durationInHours || ...) { ... } // Handled by Zod (optionality)

    // First, check if the webinar plan exists (still necessary)
    // join-loading: allow write-path read (POST/PATCH/DELETE); joining it is a separate, named decision
    const existingPlan = await prisma.webinarPlan.findUnique({
      where: { id },
      include: {
        expertProfile: PROFILE_OWNER_SELECT,
        topics: true,
        webinars: {
          include: {
            appointment: {
              include: {
                // #1071 — live rows only; dead RESCHEDULED must not own [0].
                occurrences: LIVE_SLOTS_INCLUDE,
              },
            },
          },
        },
      },
    });

    if (!existingPlan) {
      return NextResponse.json(
        { error: `Webinar plan with ID ${id} not found` },
        { status: 404 },
      );
    }

    // Verify ownership - user must own this webinar plan
    if (
      !existingPlan.expertProfile ||
      existingPlan.expertProfile.userId !== session.user.id
    ) {
      return NextResponse.json(
        { error: "You do not have permission to update this webinar" },
        { status: 403 },
      );
    }

    const orgRefusal = await orgPlanEditRefusal(
      prisma,
      existingPlan,
      existingPlan.expertProfile.id,
    );
    if (orgRefusal) return NextResponse.json(orgRefusal, { status: 403 });

    const reassignmentRefusal = await refuseForeignProfileReassignment(
      session.user.id,
      existingPlan.expertProfileId,
      expertProfileId,
    );
    if (reassignmentRefusal) return reassignmentRefusal;

    // Topics are created only once the edit is authorised.
    const topicIds =
      topicNames === undefined
        ? undefined
        : await findOrCreateTopics(topicNames);

    // A supplied webinarId must name an instance of this plan; otherwise use its first.
    const webinarToUpdate = webinarId
      ? await prisma.webinar.findFirst({
          where: { id: webinarId, webinarPlanId: id },
          include: {
            appointment: {
              include: {
                occurrences: LIVE_SLOTS_INCLUDE,
              },
            },
          },
        })
      : existingPlan.webinars.length > 0
        ? existingPlan.webinars[0]
        : null;

    if (webinarId && !webinarToUpdate) {
      return NextResponse.json(
        { error: `Webinar ${webinarId} not found on plan ${id}` },
        { status: 404 },
      );
    }

    if (
      !webinarToUpdate &&
      (status !== undefined || scheduledAt !== undefined)
    ) {
      return NextResponse.json(
        {
          error:
            "Cannot update status or scheduling: no webinar instance found",
        },
        { status: 400 },
      );
    }

    const minSeatsRefused = minSeatsRefusal(
      minSeats === undefined ? existingPlan.minSeats : minSeats,
      maxParticipants ??
        webinarToUpdate?.maxParticipants ??
        existingPlan.maxParticipants,
    );
    if (minSeatsRefused) return minSeatsRefused;
    assertGroupEditPrice(
      {
        kind: "WEBINAR",
        pricePaise: existingPlan.pricePaise,
        durationInHours: existingPlan.durationInHours,
        screenShare: existingPlan.screenShare,
      },
      { pricePaise, durationInHours, screenShare },
      status === "SCHEDULED" && webinarToUpdate?.status === "DRAFT",
    );

    // Calculate startTime and endTime if scheduledAt is provided
    let startTime = undefined;
    let endTime = undefined;
    // A draft cleared of its time gives its session back.
    const clearsDraftTime =
      scheduledAt === null && webinarToUpdate?.status === "DRAFT";

    // Use the validated scheduledAt (optional) and durationInHours (required if scheduledAt provided for calc)
    if (scheduledAt) {
      // Zod refine should ensure valid date string if present
      const scheduledDate = new Date(scheduledAt);
      if (isNaN(scheduledDate.getTime())) {
        throw new Error(
          "Invalid scheduledAt date format after validation (PATCH).",
        );
      }

      // The editor resends the stored time on every save; only a changed time
      // is a new schedule and has to pass the event-time rules.
      const currentStart = webinarToUpdate?.appointment?.occurrences?.find(
        (s) => !isDeadOccurrence(s),
      )?.startsAt;
      if (
        !currentStart ||
        new Date(currentStart).getTime() !== scheduledDate.getTime()
      ) {
        const timeRefusal = eventTimeRefusal(scheduledDate, "create");
        if (timeRefusal) {
          return NextResponse.json(
            { error: timeRefusal.message, code: timeRefusal.code },
            { status: 400 },
          );
        }
      }

      startTime = scheduledDate;

      // Duration needed to calculate end time. Use plan's existing if not provided in patch.
      // Ensure durationInHours from validatedData (optional) or existingPlan is valid
      const effectiveDuration = durationInHours ?? existingPlan.durationInHours;
      if (typeof effectiveDuration !== "number" || effectiveDuration <= 0) {
        throw new Error("Invalid duration for calculating end time.");
      }

      endTime = eventEndOf(scheduledDate, effectiveDuration * 60);
    } else if (
      !clearsDraftTime &&
      durationInHours !== undefined &&
      webinarToUpdate?.appointment?.occurrences?.length
    ) {
      // Duration-only change: keep the live run's earliest start.
      const existingSlot = webinarToUpdate.appointment.occurrences.find(
        (s) => !isDeadOccurrence(s),
      );
      if (existingSlot) {
        startTime = existingSlot.startsAt;
        endTime = new Date(
          startTime.getTime() + durationInHours * 60 * 60 * 1000,
        );
        console.log(
          "Recalculated slot end time due to duration change (PATCH):",
          {
            startTime: startTime.toISOString(),
            endTime: endTime.toISOString(),
            newDuration: durationInHours,
          },
        );
      }
    }

    // A webinar goes live only once it has a time.
    if (
      status === "SCHEDULED" &&
      webinarToUpdate?.status === "DRAFT" &&
      !startTime &&
      (clearsDraftTime ||
        !webinarToUpdate.appointment?.occurrences?.some(
          (s) => !isDeadOccurrence(s),
        ))
    ) {
      return NextResponse.json(
        {
          error: "Set a time for this webinar before you publish it.",
          code: "EVENT_TIME_INVALID",
        },
        { status: 400 },
      );
    }

    const effectiveDurationForSlots =
      durationInHours ?? existingPlan.durationInHours;
    const liveRun = (webinarToUpdate?.appointment?.occurrences ?? []).filter(
      (s) => !isDeadOccurrence(s),
    );
    const timeMoved =
      !!startTime &&
      !!endTime &&
      !(
        liveRun.length === 1 &&
        new Date(liveRun[0].startsAt).getTime() === startTime.getTime() &&
        new Date(liveRun[0].endsAt).getTime() === endTime.getTime()
      );
    // The editor re-sends an untouched time; a draft saved before drafts held
    // theirs keeps its session as it is until it moves or is published.
    if (
      webinarToUpdate?.status === "DRAFT" &&
      status !== "SCHEDULED" &&
      !timeMoved &&
      (!expertProfileId || expertProfileId === existingPlan.expertProfileId)
    ) {
      startTime = undefined;
      endTime = undefined;
    }

    // Host time this edit can make busy: the new run, or the live run being
    // published or handed to another owner. Lock order: event → slot batch.
    const ownerForBatch = expertProfileId ?? existingPlan.expertProfileId;
    const batchWindows =
      startTime && endTime
        ? [{ startsAt: startTime, endsAt: endTime }]
        : status === "SCHEDULED" ||
            (expertProfileId &&
              expertProfileId !== existingPlan.expertProfileId)
          ? (webinarToUpdate?.appointment?.occurrences ?? [])
              .filter((s) => !isDeadOccurrence(s))
              .map((s) => ({ startsAt: s.startsAt, endsAt: s.endsAt }))
          : [];
    const batchProfiles =
      batchWindows.length > 0 && ownerForBatch
        ? [ownerForBatch, ...(await acceptedCohostProfileIds("WEBINAR", id))]
        : [];

    // Update webinar plan and related data in a transaction
    const result = await withEventCheckoutLock(
      webinarToUpdate
        ? { appointmentType: "WEBINAR", eventId: webinarToUpdate.id }
        : null,
      (renewEventLock) =>
        withHostSlotBatch(
          hostBatchEntries(batchProfiles, batchWindows),
          (renewHostBatch) =>
            withSerializableRetry(async () => {
              // Re-armed ahead of each attempt, outside the transaction: a lost grant writes nothing.
              await renewEventLock();
              await renewHostBatch();
              return prisma.$transaction(
                async (tx) => {
                  await lockHostBatchInTx(
                    tx,
                    hostBatchEntries(batchProfiles, batchWindows),
                  );
                  if (
                    webinarToUpdate?.status === "DRAFT" &&
                    (clearsDraftTime || timeMoved)
                  ) {
                    await assertStillDraft(tx, "WEBINAR", webinarToUpdate.id);
                  }
                  // An edit that takes host time queues behind a team change on
                  // the plan, then refuses a team its batch did not cover.
                  if (batchProfiles.length > 0) {
                    await lockPlanForMove(tx, "WEBINAR", id, batchProfiles);
                    // With no new time sent, the run this edit publishes is the one its batch holds.
                    if (!(startTime && endTime) && webinarToUpdate) {
                      await assertBatchCoversSessions(
                        tx,
                        {
                          appointment: { webinarId: webinarToUpdate.id },
                          ...liveOccurrenceWhere,
                        },
                        batchWindows,
                      );
                    }
                  }
                  // -> Use topics from existingPlan fetched *before* the transaction
                  const currentTopicIdsFromOuterScope = existingPlan.topics.map(
                    (t) => t.id,
                  );
                  console.log(
                    `[Before Transaction Update] Topics from initial fetch for plan ${id}:`,
                    currentTopicIdsFromOuterScope,
                  );

                  // Prepare base update data using validated fields (excluding topics for now)
                  const updateData: Prisma.WebinarPlanUpdateInput = {};
                  if (title !== undefined) updateData.title = title;
                  if (description !== undefined)
                    updateData.description = description;
                  if (durationInHours !== undefined)
                    updateData.durationInHours = durationInHours;
                  if (pricePaise !== undefined)
                    updateData.pricePaise = pricePaise;
                  // The editor shows a webinar's effective capacity, so an edit moves
                  // that webinar's override; the plan's default moves only without one.
                  if (maxParticipants !== undefined && !webinarToUpdate)
                    updateData.maxParticipants = maxParticipants;
                  // #1780 row 2 — the window lives on the plan; seats snapshot it.
                  if (refundWindowHours !== undefined)
                    updateData.refundWindowHours = refundWindowHours;
                  if (language !== undefined) updateData.language = language;
                  if (level !== undefined) updateData.level = level;
                  if (prerequisites !== undefined)
                    updateData.prerequisites = prerequisites;
                  if (materialProvided !== undefined)
                    updateData.materialProvided = materialProvided;
                  if (certificateProvided !== undefined)
                    updateData.certificateProvided = certificateProvided;
                  if (waitlistEnabled !== undefined)
                    updateData.waitlistEnabled = waitlistEnabled;
                  if (waitlistMax !== undefined)
                    updateData.waitlistMax = waitlistMax;
                  if (recordingEnabled !== undefined)
                    updateData.recordingEnabled = recordingEnabled;
                  if (screenShare !== undefined) {
                    await assertScreenShareNotLowered(
                      tx,
                      { kind: "webinar", id },
                      { stored: existingPlan.screenShare, edited: screenShare },
                    );
                    updateData.screenShare = screenShare;
                  }
                  if (minSeats !== undefined) updateData.minSeats = minSeats;
                  if (shareRecordingsWithAllAttendees !== undefined)
                    updateData.shareRecordingsWithAllAttendees =
                      shareRecordingsWithAllAttendees;
                  if (learningOutcomes !== undefined)
                    updateData.learningOutcomes = learningOutcomes;
                  if (subtitle !== undefined) updateData.subtitle = subtitle;
                  if (targetAudience !== undefined)
                    updateData.targetAudience = targetAudience;
                  if (whatsIncluded !== undefined)
                    updateData.whatsIncluded = whatsIncluded;
                  if (faqs !== undefined)
                    updateData.faqs = faqReplaceNested(faqs);
                  if (expertProfileId !== undefined)
                    updateData.expertProfile = {
                      connect: { id: expertProfileId },
                    };

                  // Handle topics: topicIds are already validated/created by findOrCreateTopics
                  if (topicIds !== undefined) {
                    updateData.topics = {
                      set: topicIds.map((topicId: string) => ({ id: topicId })),
                    };
                    console.log(
                      `Syncing topics with provided IDs: [${topicIds.join(", ")}]`,
                    );
                  } else {
                    console.log(
                      "topics is undefined in PATCH request. Existing topics will not be modified.",
                    );
                  }

                  // Execute the plan update only if there are changes
                  let updatedWebinarPlan = existingPlan;
                  if (
                    Object.keys(updateData).length > 0 ||
                    topicIds !== undefined
                  ) {
                    // Check topics for changes
                    updatedWebinarPlan = await tx.webinarPlan.update({
                      where: { id },
                      data: updateData,
                      include: {
                        expertProfile: PROFILE_OWNER_SELECT,
                        topics: true,
                        webinars: {
                          // Ensure webinars relation is included
                          include: {
                            // And nest includes to match existingPlan type
                            appointment: {
                              // Include the appointment
                              include: {
                                // And the slots within the appointment
                                occurrences: true,
                              },
                            },
                          },
                        },
                      },
                    });
                  }

                  // Switching the list off closes it silently, in this transaction.
                  if (waitlistEnabled === false) {
                    await expireEventWaitlistForPlan(tx, "WEBINAR", id);
                  }

                  // Update the webinar instance status if provided in the validated data
                  let updatedWebinar = webinarToUpdate;
                  let seatOpened: StagedSeatOpened | null = null;
                  let capacityRaised = false;
                  if (updatedWebinar) {
                    const webinarUpdateData: Prisma.WebinarUpdateInput = {};

                    // Publishing DRAFT -> SCHEDULED is the only status edge an edit may
                    // move; any other change matches zero rows and answers 409.
                    const publishing =
                      status === "SCHEDULED" &&
                      updatedWebinar.status === "DRAFT";
                    const effectiveWebinarStatus =
                      status ?? updatedWebinar.status;
                    // A draft holds its time as a published webinar does; an ended one holds none.
                    const holdsTime =
                      effectiveWebinarStatus === "SCHEDULED" ||
                      effectiveWebinarStatus === "DRAFT";
                    let statusChanged = false;
                    if (
                      status !== undefined &&
                      status !== updatedWebinar.status
                    ) {
                      await transitionWebinarEvent(tx, {
                        where: { id: updatedWebinar.id },
                        to: status,
                        fromIn: EVENT_PUBLISHABLE_FROM,
                      });
                      statusChanged = true;
                    }

                    // #628 — shrinking below the people already in the room would
                    // silently strand paying registrants. Checked inside the tx (the
                    // old guard ran before it and left a TOCTOU window).
                    if (maxParticipants !== undefined) {
                      const appointmentWithSlots = updatedWebinar.appointment
                        ? await tx.appointment.findUnique({
                            where: { id: updatedWebinar.appointment.id },
                            include: {
                              participants: {
                                where: seatHoldingParticipant(new Date()),
                                select: { userId: true },
                              },
                            },
                          })
                        : null;
                      const expertUserId = existingPlan.expertProfile?.userId;
                      const enrolledCount = countWebinarParticipants(
                        appointmentWithSlots,
                        expertUserId ? [expertUserId] : [],
                      );
                      if (maxParticipants < enrolledCount) {
                        throw new CapacityBelowEnrollmentError(
                          capacityBelowRegisteredMessage(
                            maxParticipants,
                            enrolledCount,
                          ),
                        );
                      }
                      // An override equal to the plan's default is stored as null, so an
                      // untouched field never pins one; only a real raise frees a seat.
                      const override = capacityOverrideFor(
                        maxParticipants,
                        existingPlan,
                      );
                      if (override !== updatedWebinar.maxParticipants) {
                        webinarUpdateData.maxParticipants = override;
                      }
                      capacityRaised =
                        maxParticipants >
                          effectiveMaxParticipants(
                            updatedWebinar,
                            existingPlan,
                          ) && maxParticipants > enrolledCount;
                    }

                    if (Object.keys(webinarUpdateData).length > 0) {
                      updatedWebinar = await tx.webinar.update({
                        where: { id: updatedWebinar.id },
                        data: webinarUpdateData,
                        include: {
                          webinarPlan: {
                            include: {
                              expertProfile: PROFILE_OWNER_SELECT,
                              topics: true,
                            },
                          },
                          appointment: {
                            include: {
                              occurrences: true,
                            },
                          },
                        },
                      });
                    } else if (statusChanged) {
                      // Only the status moved; re-read so the response reflects it.
                      updatedWebinar = await tx.webinar.findUniqueOrThrow({
                        where: { id: updatedWebinar.id },
                        include: {
                          webinarPlan: {
                            include: {
                              expertProfile: PROFILE_OWNER_SELECT,
                              topics: true,
                            },
                          },
                          appointment: {
                            include: {
                              occurrences: true,
                            },
                          },
                        },
                      });
                    }

                    // Prefer the PATCH-requested owner when transferring the plan so
                    // rewritten atoms land on the new expert's calendar (and
                    // occurrence_no_confirmed_overlap protects the right profile).
                    const ownerProfileId =
                      expertProfileId ?? existingPlan.expertProfileId;
                    let ownerUserId: string | undefined;
                    if (
                      updatedWebinarPlan.expertProfile?.id === ownerProfileId
                    ) {
                      ownerUserId = updatedWebinarPlan.expertProfile?.userId;
                    } else if (
                      existingPlan.expertProfile?.id === ownerProfileId
                    ) {
                      ownerUserId = existingPlan.expertProfile?.userId;
                    }
                    const ownerChanged = Boolean(
                      expertProfileId &&
                      expertProfileId !== existingPlan.expertProfileId,
                    );

                    // 8. Replace the appointment's live slot run (#1071) when times change.
                    if (startTime && endTime) {
                      const appointment = updatedWebinar.appointment;

                      // #626 — a webinar with paying registrants may not be re-timed
                      // here; the reschedule workflow is the front door. Read INSIDE the
                      // txn: the pre-txn version counted payments and then committed the
                      // move, so a checkout landing in between moved the time under a
                      // registrant who had just paid for the old one.
                      if (appointment) {
                        if (await hasLearnerSeat(tx, appointment.id)) {
                          const liveSlots = (
                            await tx.appointmentOccurrence.findMany({
                              where: { appointmentId: appointment.id },
                              orderBy: { startsAt: "asc" },
                            })
                          ).filter((slot) => !isDeadOccurrence(slot));
                          const runStart = liveSlots[0]?.startsAt;
                          const runEnd =
                            liveSlots[liveSlots.length - 1]?.endsAt;
                          // Only a REAL move is blocked — the planner client re-sends
                          // scheduledAt even for a title-only edit.
                          if (
                            !runStart ||
                            !runEnd ||
                            runStart.getTime() !== startTime.getTime() ||
                            runEnd.getTime() !== endTime.getTime()
                          ) {
                            throw new ScheduleLockedError(
                              WEBINAR_TIME_LOCKED_MESSAGE,
                            );
                          }
                        }
                      }

                      // Validate here (→ 400 in catch) instead of letting
                      // buildOccurrence throw a generic Error (→ 500). TypeError
                      // also satisfies Sonar's "use TypeError for type checks" hint.
                      if (
                        typeof effectiveDurationForSlots !== "number" ||
                        !Number.isFinite(effectiveDurationForSlots) ||
                        effectiveDurationForSlots <= 0
                      ) {
                        throw new TypeError(
                          "Invalid duration for rewriting the occurrence.",
                        );
                      }
                      if (!ownerProfileId) {
                        throw new Error(
                          "Webinar plan is missing expertProfileId; cannot rewrite slots.",
                        );
                      }

                      const window = { startsAt: startTime, endsAt: endTime };
                      if (timeMoved && holdsTime) {
                        await assertEditorTimesFree(tx, {
                          planType: "WEBINAR",
                          planId: id,
                          host: {
                            profileId: ownerProfileId,
                            userId: ownerUserId,
                          },
                          windows: [window],
                          appointmentId: appointment?.id,
                        });
                      } else {
                        // An unmoved time is re-checked against calendars, never
                        // against hours published since it was set.
                        const recheck = {
                          windows: [window],
                          excludeAppointmentIds: appointment
                            ? [appointment.id]
                            : [],
                        };
                        await assertCollaboratorsAvailableForWindows(tx, {
                          planType: "WEBINAR",
                          planId: id,
                          ...recheck,
                        });
                        if (holdsTime) {
                          await assertExpertAvailableForWindows(tx, {
                            expertProfileId: ownerProfileId,
                            expertUserId: ownerUserId,
                            ...recheck,
                          });
                        }
                      }

                      if (appointment) {
                        console.log("Replacing occurrence (#1554):", {
                          appointmentId: appointment.id,
                          startTime: startTime.toISOString(),
                          endTime: endTime.toISOString(),
                          durationInHours: effectiveDurationForSlots,
                        });

                        await replaceOccurrence(tx, {
                          appointmentId: appointment.id,
                          startsAt: startTime,
                          durationInHours: effectiveDurationForSlots,
                          expertProfileId: ownerProfileId,
                          isTentative: !holdsTime,
                        });
                      } else {
                        console.log("Creating new appointment + occurrence");

                        const created = await tx.appointment.create({
                          data: {
                            webinar: { connect: { id: updatedWebinar.id } },
                            appointmentType: "WEBINAR",
                            occurrences: {
                              create: buildOccurrence({
                                startsAt: startTime,
                                durationInHours: effectiveDurationForSlots,
                                expertProfileId: ownerProfileId,
                                isTentative: !holdsTime,
                              }),
                            },
                          },
                          select: { id: true },
                        });
                        // seat the (possibly transferred) owner as EXPERT.
                        const owner = await tx.expertProfile.findUnique({
                          where: { id: ownerProfileId },
                          select: { userId: true },
                        });
                        if (owner) {
                          await recordParticipants(
                            tx,
                            created.id,
                            [{ userId: owner.userId, role: "EXPERT" }],
                            { status: "CONFIRMED" },
                          );
                        }
                      }
                    } else if (clearsDraftTime && updatedWebinar.appointment) {
                      await releaseDraftSessions(
                        tx,
                        updatedWebinar.appointment.id,
                        WEBINAR_TIME_LOCKED_MESSAGE,
                      );
                    } else if (
                      (publishing || ownerChanged) &&
                      updatedWebinar.appointment
                    ) {
                      // #2010 — publishing a DRAFT webinar or transferring a webinar's
                      // expertProfileId without resending scheduledAt: verify co-host
                      // and target host availability, then synchronize the occurrence(s).
                      const liveWindows = updatedWebinar.appointment.occurrences
                        .filter((s) => !isDeadOccurrence(s))
                        .map((s) => ({
                          startsAt: s.startsAt,
                          endsAt: s.endsAt,
                        }));
                      if (liveWindows.length > 0) {
                        await assertCollaboratorsAvailableForWindows(tx, {
                          planType: "WEBINAR",
                          planId: id,
                          windows: liveWindows,
                          excludeAppointmentIds: [
                            updatedWebinar.appointment.id,
                          ],
                        });
                        if (holdsTime && ownerProfileId) {
                          await assertExpertAvailableForWindows(tx, {
                            expertProfileId: ownerProfileId,
                            expertUserId: ownerUserId,
                            windows: liveWindows,
                            excludeAppointmentIds: [
                              updatedWebinar.appointment.id,
                            ],
                          });
                        }
                      }
                      if (
                        ownerChanged &&
                        ownerProfileId &&
                        liveWindows.length > 0 &&
                        typeof effectiveDurationForSlots === "number" &&
                        Number.isFinite(effectiveDurationForSlots) &&
                        effectiveDurationForSlots > 0 &&
                        typeof tx.appointmentOccurrence?.findMany === "function"
                      ) {
                        await replaceOccurrence(tx, {
                          appointmentId: updatedWebinar.appointment.id,
                          startsAt: liveWindows[0].startsAt,
                          durationInHours: effectiveDurationForSlots,
                          expertProfileId: ownerProfileId,
                          isTentative: !holdsTime,
                        });
                      } else {
                        await tx.appointmentOccurrence?.updateMany?.({
                          where: {
                            appointmentId: updatedWebinar.appointment.id,
                            deletedAt: null,
                          },
                          data: {
                            ...(publishing ? { isTentative: false } : {}),
                            ...(ownerChanged && ownerProfileId
                              ? { expertProfileId: ownerProfileId }
                              : {}),
                          },
                        });
                      }
                    }

                    // The notice guards decide whether the new capacity frees anything.
                    if (capacityRaised && updatedWebinar.appointment) {
                      seatOpened = await stageSeatOpenedNotices(
                        tx,
                        updatedWebinar.appointment.id,
                        new Date(),
                      );
                    }

                    // Retrieve the fully updated webinar after all changes
                    updatedWebinar = await tx.webinar.findUnique({
                      where: { id: updatedWebinar.id },
                      include: {
                        webinarPlan: {
                          include: {
                            expertProfile: PROFILE_OWNER_SELECT,
                            topics: true,
                          },
                        },
                        appointment: {
                          include: {
                            occurrences: true,
                          },
                        },
                      },
                    });
                  }

                  // A session scheduled or moved without a transition: the plan's event and team chats recompute their dates.
                  await markChatDirty(tx, [
                    { scope: "WEBINAR_PLAN", scopeId: updatedWebinarPlan.id },
                  ]);
                  return {
                    webinarPlan: updatedWebinarPlan,
                    webinar: updatedWebinar,
                    seatOpened,
                  };
                },
                {
                  timeout: 10000, // 10 second timeout
                  maxWait: 5000, // 5 second max wait
                  isolationLevel: "Serializable", // Highest isolation level
                },
              );
            }),
        ),
    );

    console.log(
      "Update transaction completed successfully. Returning updated webinar data.",
    );
    await scheduleChatPass("WEBINAR_PLAN", result.webinarPlan.id);
    await scheduleAfter(
      () => finishSeatOpenedNotices(result.seatOpened),
      "webinar-update.seat-opened",
    );

    await purgePlanSurfaces([existingPlan, result.webinarPlan]);
    // Transform topics to strings in response
    let responseData;
    if (result.webinar) {
      responseData = withPlanCurrency(
        transformNestedPlanTopics(result.webinar, "webinarPlan"),
      );
    } else {
      responseData = {
        ...withSettlementCurrency(result.webinarPlan),
        topics: result.webinarPlan.topics.map((t) => t.name),
      };
    }

    return NextResponse.json({ data: responseData }, { status: 200 });
  } catch (error) {
    const refusal = planEditRefusal(error);
    if (refusal) return refusal;
    // --- Zod Error Handling ---
    if (error instanceof z.ZodError) {
      console.error("Validation Error (PATCH Catch):", error.issues);
      return NextResponse.json(
        { error: "Invalid input", details: error.issues },
        { status: 400 },
      );
    }
    // --- End Zod Error Handling ---

    // Shrinking below the current roster is a user error, not a 500.
    if (error instanceof CapacityBelowEnrollmentError) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    if (
      error instanceof TypeError &&
      error.message.includes("Invalid duration")
    ) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    // #626 — frozen times on a booked webinar is a user error, not a 500.
    if (error instanceof ScheduleLockedError) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    // #1319 — an illegal status move (stale tab, cancelled event) is a 409.
    if (error instanceof IllegalTransitionError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.httpStatus },
      );
    }
    // AE-2 — co-host clash is a conflict, not a server error.
    if (error instanceof CollaboratorUnavailableError) {
      return NextResponse.json({ error: error.message }, { status: 409 });
    }
    // A time the editor may not write: the sentence names it and who is busy.
    if (error instanceof BookingRuleError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.httpStatus },
      );
    }
    // Lock outcomes are structured answers, never a 500.
    if (
      error instanceof EventCheckoutBusyError ||
      error instanceof EventCheckoutLockUnavailableError ||
      error instanceof BookingLockUnavailableError
    ) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.httpStatus },
      );
    }
    // #2010 — host overlap against live hold / co-host commitment / session → 409.
    if (error instanceof ExpertScheduleConflictError) {
      return NextResponse.json({ error: error.message }, { status: 409 });
    }
    // #784 — owner overlap on the shared exclusion constraint → 409, not 500.
    if (isExclusionViolation(error)) {
      return NextResponse.json(
        {
          error:
            "That time conflicts with another confirmed session on your calendar.",
        },
        { status: 409 },
      );
    }

    console.error("Error updating webinar with plan:", error);

    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "bookings" } },
    );
    return NextResponse.json(
      { error: "An error occurred while updating the webinar" },
      { status: 500 },
    );
  }
}
