/**
 * Mentorship Slot Validation API Route
 *
 * Refactored to use unified ScheduleValidationService + MentorshipValidationService
 * Reduced from 240 lines to ~100 lines
 *
 * VALIDATION LAYERS:
 * 1. Zod schema validation - Type-safe validation with automatic type inference
 * 2. ScheduleValidationService - Validates business rules (conflicts, availability, etc.)
 * 3. MentorshipValidationService - Validates subscription-specific rules (cycle window and cap, plan total)
 */

import { readJsonBody } from "@/lib/api/parse";
import * as Sentry from "@sentry/nextjs";
import prisma from "@/lib/prisma";
import { NextRequest, NextResponse } from "next/server";
import { ScheduleValidationService } from "@/utils/scheduling-engine/ScheduleValidationService";
import { MentorshipValidationService } from "@/utils/mentorshipValidation";
import {
  soldSessionMinutes,
  soldSessionsPerWeek,
} from "@/lib/booking/entitlement";
import {
  validationRequestSchema,
  eventIdSchema,
} from "@/schemas/slotAllocation/validationSchemas";
import { refuseMalformedEventId } from "@/lib/booking/request-route-guards";
import { ZodError } from "zod";
import type { SlotConflictResult } from "@/utils/scheduling-engine/types";
import { requireApiAuth, authorizeEventAccess } from "@/lib/auth-helpers";
import {
  categorizeValidationErrors,
  conflictDetailsBySlot,
  findTentativeOccurrenceIdsForEvent,
} from "@/lib/booking/validate-conflict-view";
import {
  readPickedTimes,
  settleWithAllocator,
} from "@/lib/booking/validate-final-answer";
import { requestDeadline } from "@/lib/api/request-budget";
import { applyRateLimit, eventMutationLimiter } from "@/lib/rate-limit";

interface ValidationResult extends SlotConflictResult {
  mentorshipValidation?: Awaited<
    ReturnType<MentorshipValidationService["validateMentorshipSlots"]>
  >;
}

const mentorshipInclude = {
  mentorshipPlan: {
    include: {
      expertProfile: {
        select: {
          user: { select: { id: true, timezone: true } },
          scheduleType: true,
          availabilityWindowsWeekly: true,
          availabilityWindowsCustom: true,
        },
      },
    },
  },
  requestedBy: {
    include: {
      user: { select: { id: true } },
    },
  },
} as const;

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ mentorshipId: string }> },
) {
  const deadline = requestDeadline();
  try {
    const authResult = await requireApiAuth();
    if (authResult.error) return authResult.error;

    const { mentorshipId } = await params;

    // Id shape before the authz read: no lookup on an arbitrary string.
    const malformed = refuseMalformedEventId(mentorshipId);
    if (malformed) return malformed;

    const authzError = await authorizeEventAccess(
      authResult.session,
      "mentorship",
      mentorshipId,
      request.method,
    );
    if (authzError) return authzError;

    // #831 — event mutations previously had no limiter
    const rl = await applyRateLimit(
      eventMutationLimiter,
      authResult.session.user.id,
    );
    if (rl) return rl;

    // LAYER 1: Zod Schema Validation (type-safe, automatic type inference)
    try {
      // Validate mentorship ID from URL params
      eventIdSchema.parse(mentorshipId);

      // Validate request body and get typed data
      const read = await readJsonBody(request);
      if (read.error) return read.error;
      const body = validationRequestSchema.parse(read.body);

      // Fetch mentorship with necessary relations
      const mentorship = await prisma.mentorship.findUnique({
        where: { id: mentorshipId },
        include: mentorshipInclude,
      });

      if (!mentorship) {
        return NextResponse.json(
          { error: "Mentorship not found" },
          { status: 404 },
        );
      }

      const { mentorshipPlan } = mentorship;
      const { expertProfile } = mentorshipPlan;

      if (!expertProfile) {
        return NextResponse.json(
          { error: "Expert profile not found" },
          { status: 400 },
        );
      }

      const picked = await readPickedTimes(
        "mentorship",
        mentorshipId,
        body.slots,
      );
      const slotDates = picked.starts.map((slot) => new Date(slot));

      // Exclude this mentorship's own tentative occurrences (initial request
      // holds or released reschedule occurrences) so they are not reported as
      // conflicts or double-counted against weekly/total limits.
      const excludeOccurrenceIds = await findTentativeOccurrenceIdsForEvent(
        prisma,
        { mentorshipId },
      );
      const learnerUserId = mentorship.requestedBy?.user?.id;

      // Mentorship rules (the current cycle's window and cap, the plan total);
      // the cycle window is also the period the business validation clamps to.
      const mentorshipValidationService = new MentorshipValidationService(
        prisma,
      );
      const mentorshipValidation =
        await mentorshipValidationService.validateMentorshipSlots(
          mentorshipId,
          picked.starts,
          [],
          excludeOccurrenceIds,
        );

      // LAYER 2: Business Logic Validation (conflicts, availability, consecutive slots, etc.)
      const validationService = new ScheduleValidationService(prisma);
      const validationResult = await validationService.validate(
        "mentorship",
        mentorshipId,
        slotDates,
        {
          userId: expertProfile.user.id,
          scheduleType: expertProfile.scheduleType,
          availabilityWindowsWeekly: expertProfile.availabilityWindowsWeekly,
          availabilityWindowsCustom: expertProfile.availabilityWindowsCustom,
          timezone: expertProfile.user.timezone || undefined,
        },
        {
          durationInMonths: mentorshipPlan.durationInMonths,
          // The terms frozen at purchase, not today's plan row.
          sessionsPerWeek: soldSessionsPerWeek(mentorship),
          sessionDurationInHours: soldSessionMinutes(mentorship) / 60,
          schedulingPeriodStartsAt: mentorshipValidation.mentorshipPeriod.start,
          schedulingPeriodEndsAt: mentorshipValidation.mentorshipPeriod.end,
          schedulingTimezone: mentorship.schedulingTimezone,
        },
        [],
        {
          learnerUserId,
          excludeOccurrenceIds,
          expertProfileId: mentorshipPlan.expertProfileId,
        },
      );
      const viewer = {
        userId: authResult.session.user.id,
        isEventExpert: authResult.session.user.id === expertProfile.user.id,
      };
      const conflictDetails = conflictDetailsBySlot(validationResult.conflicts);

      const perTime: ValidationResult = {
        ...categorizeValidationErrors({
          errors: validationResult.errors,
          slots: picked.starts,
          conflictDetails,
          viewer,
          resolveFallbackType: (message) =>
            message.includes("mentorship") ? "Mentorship" : "Consultation",
        }),
        mentorshipValidation,
      };

      const answer = await settleWithAllocator(
        picked,
        perTime,
        deadline,
        authResult.session.user,
      );
      return "response" in answer ? answer.response : NextResponse.json(answer);
    } catch (validationError) {
      // Zod validation errors - return 400 Bad Request
      // The issue paths are developer detail: logged, never the user copy.
      if (validationError instanceof ZodError) {
        console.error(
          "Validation request refused:",
          JSON.stringify(validationError.issues),
        );
        return NextResponse.json(
          {
            error:
              "This request couldn't be read. Reload the page and try again.",
            errorCode: "VALIDATION_ERROR",
          },
          { status: 400 },
        );
      }
      throw validationError; // Re-throw non-validation errors
    }
  } catch (error) {
    // Catch-all for unexpected errors (database errors, network issues, etc.)
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "bookings" } },
    );
    console.error("Validation error:", error);
    return NextResponse.json(
      {
        error: "Couldn't check these times. Try again in a moment.",
        errorCode: "UNKNOWN_ERROR",
      },
      { status: 500 },
    );
  }
}
