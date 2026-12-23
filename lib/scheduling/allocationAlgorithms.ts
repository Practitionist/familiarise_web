import * as Sentry from "@sentry/nextjs";
import {
  CalendarInterval,
  calculateRequiredSlots,
  validateSlotDistribution,
} from "./calendarUtils";
import { countSessionsForDay } from "./intervalSelectionValidation";
import { isRecurringEventType } from "@/utils/scheduling-engine/types";
import { AllocationService } from "./allocationService";

/**
 * Client-side pre-validation + submission for the manual and requested
 * allocation modes. Auto mode has no client engine: the hook submits
 * `isAuto: true` and the SERVER picks the slots (utils/scheduling-engine/,
 * preference scoring per #1065). The old client auto-allocator that lived
 * here — strategies, scoring, week distribution — survived only as a test
 * oracle after #997 Phase 1 and is deleted (#997/#1132); the parity suite
 * now exercises the real validators instead.
 */

export interface AllocationOptions {
  eventType: "consultation" | "subscription" | "webinar" | "class";
  eventId: string;
  durationInMonths?: number;
  sessionsPerWeek?: number;
  sessionDurationInHours?: number;
  durationInHours?: number; // FIXED: Add durationInHours for consultations and webinars
  startDate?: Date; // Required for subscriptions and classes
  endDate?: Date; // Required for subscriptions and classes
  totalSessions?: number; // Authoritative session count from plan (overrides weeks × sessionsPerWeek)
  requestedSlots?: CalendarInterval[];
  pastConfirmedSlotCount?: number; // For in-progress recurring events
  // Idempotency-Key for the allocate request; a double-submit replays the
  // original batch server-side instead of double-booking (#837).
  idempotencyKey?: string;
  // Reject with 409 if the event already has confirmed slots (multi-tab guard).
  initialAllocation?: boolean;
  /** #1012 — reschedule stale-tab precondition. */
  expectedTentativeSlotCount?: number;
  /**
   * The consultant explicitly accepting the selected times as-is, outside
   * their published availability. Skips ONLY the availability-window check —
   * conflicts, caps, and period checks still apply. The server re-gates this
   * on the event consultant, so a consultee sending it is silently downgraded.
   */
  override?: boolean;
  /** #1766 — the subscription already holds sessions; append the next cycle. */
  topUp?: boolean;
  /**
   * The expert confirmed placing fewer sessions than the plan holds (recurring
   * events only); the rest stay pending, exactly as an auto partial does.
   */
  allowPartial?: boolean;
  // Timezone defining the limit day/week buckets (ADR B9); defaults to
  // Asia/Kolkata in the shared helpers.
  schedulingTimezone?: string;
  /** The zone the page shows times in, for a refusal that names one. */
  displayZone?: string;
}

export interface AllocationResult {
  success: boolean;
  selectedSlots: CalendarInterval[];
  error?: string;
  /** Structured code from the server (NO_AVAILABILITY, PERIOD_ENDED, etc.). */
  errorCode?: string;
  /** On a 409 TIMES_TAKEN: the session starts (ISO) someone else took. */
  takenSlotStarts?: string[];
  /** On a SLOT_SHORTAGE: whole sessions picked vs the plan's, for the partial confirm. */
  placeableSessions?: number;
  /** The sessions the plan needs: on a SLOT_SHORTAGE, and on a partial save. */
  requiredSessions?: number;
  /** A save that placed fewer sessions than the plan needs, in whole sessions. */
  partial?: boolean;
  placedSessions?: number;
  unplacedSessions?: number;
  strategy?: string;
  /** HTTP status of a failed allocate call — 409 means "allocated elsewhere". */
  httpStatus?: number;
  /** The saved times wait on the learner's payment. */
  awaitingPayment?: boolean;
  /** When the pay link minted by this call stops being payable. */
  payExpiresAt?: Date | null;
}

export class AllocationAlgorithms {
  /**
   * Manual allocation - uses the slots selected by the user
   * ENHANCED: Better validation and error handling
   */
  static async manualAllocate(
    selectedSlots: CalendarInterval[],
    options: AllocationOptions,
  ): Promise<AllocationResult> {
    try {
      // VALIDATION: Check required slots count
      // Pass durationInHours for consultations/webinars, sessionDurationInHours for subscriptions/classes
      const rawRequired = calculateRequiredSlots(
        options.eventType,
        options.durationInMonths,
        options.sessionsPerWeek,
        options.durationInHours || options.sessionDurationInHours,
        options.startDate,
        options.endDate,
        options.totalSessions,
      );

      // For in-progress recurring events, subtract past confirmed slots
      const pastCount = options.pastConfirmedSlotCount || 0;
      const requiredSlots =
        isRecurringEventType(options.eventType) && pastCount > 0
          ? Math.max(0, rawRequired - pastCount)
          : rawRequired;

      // A top-up's count is the server's (cycle-aware); fewer sessions than a
      // recurring plan holds is a question for the expert, not a refusal.
      if (!options.topUp && selectedSlots.length !== requiredSlots) {
        const slotsPerSession = Math.max(
          1,
          Math.round(
            (options.durationInHours || options.sessionDurationInHours || 1) *
              2,
          ),
        );
        const picked = Math.floor(selectedSlots.length / slotsPerSession);
        const required = Math.ceil(requiredSlots / slotsPerSession);
        const isShort =
          isRecurringEventType(options.eventType) &&
          selectedSlots.length < requiredSlots &&
          picked > 0;
        if (!isShort) {
          return {
            success: false,
            selectedSlots: [],
            error: `Pick times for ${required} session${required === 1 ? "" : "s"}; ${picked} picked.`,
          };
        }
        if (!options.allowPartial) {
          return {
            success: false,
            selectedSlots: [],
            errorCode: "SLOT_SHORTAGE",
            placeableSessions: picked,
            requiredSessions: required,
            error: `You picked ${picked} of ${required} sessions.`,
          };
        }
      }

      // VALIDATION: No past slots allowed
      const now = new Date();
      const pastSlots = selectedSlots.filter((slot) => slot.startTime < now);
      if (pastSlots.length > 0) {
        return {
          success: false,
          selectedSlots: [],
          error: "Cannot allocate slots in the past",
        };
      }

      // BUSINESS RULE: Webinar slots must be consecutive
      if (options.eventType === "webinar" && selectedSlots.length > 1) {
        const sortedSlots = [...selectedSlots].sort(
          (a, b) => a.startTime.getTime() - b.startTime.getTime(),
        );

        for (let i = 1; i < sortedSlots.length; i++) {
          const prevSlot = sortedSlots[i - 1];
          const currentSlot = sortedSlots[i];
          if (currentSlot.startTime.getTime() !== prevSlot.endTime.getTime()) {
            return {
              success: false,
              selectedSlots: [],
              error: "Webinar slots must be consecutive",
            };
          }
        }
      }

      // BUSINESS RULE: Subscription/Class distribution validation
      if (
        options.eventType === "subscription" ||
        options.eventType === "class"
      ) {
        if (!options.sessionsPerWeek) {
          return {
            success: false,
            selectedSlots: [],
            error:
              "Calls per week is required for subscription/class allocation",
          };
        }

        // Calculate slotsPerWeek based on actual session duration
        // slotsPerSession = sessionDurationInHours / 0.5 (since each slot is 30 min)
        // slotsPerWeek = sessionsPerWeek * slotsPerSession
        const slotsPerSession = Math.ceil(
          (options.sessionDurationInHours || 1) / 0.5,
        );
        const slotsPerWeek = options.sessionsPerWeek * slotsPerSession;

        const distributionValidation = validateSlotDistribution(
          selectedSlots,
          slotsPerWeek,
          options.schedulingTimezone,
        );

        if (!distributionValidation.isValid) {
          return {
            success: false,
            selectedSlots: [],
            error: distributionValidation.errorMessage,
          };
        }

        // Selected slots must decompose into complete CONSECUTIVE sessions
        // (including sessions that cross midnight) — a length-modulo check
        // alone would let scattered fragments reach the required total while
        // forming no real session, which the server then rejects.
        const { sessions } = countSessionsForDay(
          selectedSlots,
          slotsPerSession,
        );
        if (sessions * slotsPerSession !== selectedSlots.length) {
          return {
            success: false,
            selectedSlots: [],
            error: `Each session needs ${slotsPerSession} consecutive slots; an incomplete session is selected.`,
          };
        }
      }

      // Call the allocation service
      const allocationResult = await AllocationService.allocateSlots(
        options.eventType,
        options.eventId,
        selectedSlots,
        {
          idempotencyKey: options.idempotencyKey,
          initialAllocation: options.initialAllocation,
          expectedTentativeSlotCount: options.expectedTentativeSlotCount,
          override: options.override,
          displayZone: options.displayZone,
          topUp: options.topUp,
          allowPartial: options.allowPartial,
        },
      );

      if (!allocationResult.success) {
        return {
          success: false,
          selectedSlots: [],
          error: allocationResult.error,
          errorCode: allocationResult.errorCode,
          takenSlotStarts: allocationResult.takenSlotStarts,
          httpStatus: allocationResult.httpStatus,
        };
      }

      return {
        success: true,
        selectedSlots: selectedSlots,
        strategy: "manual",
        awaitingPayment: allocationResult.awaitingPayment,
        payExpiresAt: allocationResult.payExpiresAt,
        partial: allocationResult.partial,
        placedSessions: allocationResult.placedSessions,
        requiredSessions: allocationResult.requiredSessions,
        unplacedSessions: allocationResult.unplacedSessions,
      };
    } catch (error) {
      console.warn("Manual allocation error:", error);
      Sentry.captureException(
        error instanceof Error ? error : new Error(String(error)),
        {
          tags: { subsystem: "client", feature: "scheduling" },
          extra: { eventType: options.eventType, mode: "manual" },
        },
      );
      return {
        success: false,
        selectedSlots: [],
        error:
          error instanceof Error ? error.message : "Manual allocation failed",
      };
    }
  }

  /**
   * Allocate using the slots the consultee requested (the server's
   * "requested" mode). Formerly named preAllocate.
   */
  static async allocateRequestedSlots(
    options: AllocationOptions,
  ): Promise<AllocationResult> {
    try {
      if (!options.requestedSlots || options.requestedSlots.length === 0) {
        return {
          success: false,
          selectedSlots: [],
          error: "No requested slots provided",
        };
      }

      // Same required-count math as manual/auto, including the in-progress
      // reschedule reduction — the requested path previously skipped it and
      // rejected valid partial reschedules.
      const rawRequired = calculateRequiredSlots(
        options.eventType,
        options.durationInMonths,
        options.sessionsPerWeek,
        options.durationInHours || options.sessionDurationInHours,
        options.startDate,
        options.endDate,
        options.totalSessions,
      );

      const pastCount = options.pastConfirmedSlotCount || 0;
      const requiredSlots =
        isRecurringEventType(options.eventType) && pastCount > 0
          ? Math.max(0, rawRequired - pastCount)
          : rawRequired;

      if (options.requestedSlots.length !== requiredSlots) {
        return {
          success: false,
          selectedSlots: [],
          error: `Requested ${options.requestedSlots.length} slots but need ${requiredSlots}`,
        };
      }

      // Call the allocation service
      const allocationResult = await AllocationService.allocateSlots(
        options.eventType,
        options.eventId,
        options.requestedSlots,
        {
          useRequestedSlots: true,
          idempotencyKey: options.idempotencyKey,
          initialAllocation: options.initialAllocation,
          expectedTentativeSlotCount: options.expectedTentativeSlotCount,
        },
      );

      if (!allocationResult.success) {
        return {
          success: false,
          selectedSlots: [],
          error: allocationResult.error,
          errorCode: allocationResult.errorCode,
          takenSlotStarts: allocationResult.takenSlotStarts,
          httpStatus: allocationResult.httpStatus,
        };
      }

      return {
        success: true,
        selectedSlots: options.requestedSlots,
        strategy: "requested-slots",
      };
    } catch (error) {
      console.warn("Requested-slots allocation error:", error);
      Sentry.captureException(
        error instanceof Error ? error : new Error(String(error)),
        {
          tags: { subsystem: "client", feature: "scheduling" },
          extra: { eventType: options.eventType, mode: "requested" },
        },
      );
      return {
        success: false,
        selectedSlots: [],
        error:
          error instanceof Error
            ? error.message
            : "Requested-slots allocation failed",
      };
    }
  }
}
