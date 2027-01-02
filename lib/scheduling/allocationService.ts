import { reportSentryError } from "@/lib/observability/report";
import type { LeadPurpose } from "@/lib/booking/lead-time";
import { isExpectedRefusal } from "@/lib/errors/client-refusal";
import {
  ApiResponseError,
  OUTCOME_UNKNOWN_MESSAGE,
  retryAfterMsFromHeaders,
} from "@/lib/fetch-helpers";
import { isEventIdFormat } from "@/schemas/slotAllocation/validationSchemas";
import { CalendarInterval } from "./calendarUtils";
import { proposedTimesOf } from "@/lib/scheduling/proposed-times";
import {
  shortClassPlanSchema,
  type ShortClassPlan,
} from "@/lib/scheduling/missing-dates";
import { gridQuotaSchema } from "./grid-quota";
import { z } from "zod";
import type { SlotConflictResult } from "@/utils/scheduling-engine/types";

/** #997 Phase 2 — tooltip display metadata for a booked slot, computed
 * server-side (only present when `includeAppointmentDetails` was authorized). */
export interface OverlappingAppointmentMeta {
  id: string;
  type: string;
  title: string;
  with?: string;
  /** The host's own webinar or class that is not published yet. */
  draft?: boolean;
}

/** Shape of a raw availability slot returned from the availability-with-allocation API */
const takenStartsSchema = z.array(z.string().datetime());

/** The refusal's code, from `errorCode` or the shared `code` field. */
function codeOf(body: unknown): string | undefined {
  const parsed = z.object({ code: z.string() }).safeParse(body);
  return parsed.success ? parsed.data.code : undefined;
}

/** A class's `shortPlan` from a SLOT_SHORTAGE refusal. */
function shortPlanOf(body: unknown): ShortClassPlan | undefined {
  const parsed = z.object({ shortPlan: shortClassPlanSchema }).safeParse(body);
  return parsed.success ? parsed.data.shortPlan : undefined;
}

/** `takenSlotStarts` from a TIMES_TAKEN refusal, top level or under `details`. */
export function takenSlotStartsOf(body: unknown): string[] | undefined {
  const parsed = z
    .object({
      takenSlotStarts: takenStartsSchema.optional(),
      details: z
        .object({ takenSlotStarts: takenStartsSchema.optional() })
        .optional(),
    })
    .safeParse(body);
  if (!parsed.success) return undefined;
  return parsed.data.takenSlotStarts ?? parsed.data.details?.takenSlotStarts;
}

/** The pay window's end from the allocate response; null when absent or unreadable. */
function payExpiresAtOf(value: unknown): Date | null {
  const parsed = z.string().datetime().safeParse(value);
  return parsed.success ? new Date(parsed.data) : null;
}

/** Event context for the availability grid read. */
export interface AvailabilityContext {
  webinarId?: string;
  classId?: string;
  mentorshipId?: string;
  /** Comma-separated occurrence ids a reschedule would release. */
  releasing?: string;
  /** Adds the times this expert has proposed for a move; the route answers them to the expert and staff only. */
  proposals?: boolean;
  /** Adds the time the event's co-hosts have closed beyond the host's own hours. */
  coHostClosed?: boolean;
  /** Whose lead time the cells honour (`leadMsFor`); the route defaults to book. */
  lead?: GridLead;
}

/** The writer a grid is drawn for, so its "too soon" matches that writer's. */
export interface GridLead {
  purpose: LeadPurpose;
  /** The booking still has to be paid for (2 h for a request or an allocation). */
  unpaid?: boolean;
}

interface RawAvailabilityApiSlot {
  slotId: string;
  startsAt: string;
  endsAt: string;
  bookingStatus: "available" | "partially-booked" | "fully-booked";
  type: "WEEKLY" | "CUSTOM";
  tooSoon?: boolean;
  limitReached?: boolean;
  outsideCoHostHours?: boolean;
  outsideCoHostHoursOf?: string[];
  /** Time a co-host has closed that is no cell of the host's hours; sent only when asked for. */
  hostClosed?: boolean;
  beyondHorizon?: boolean;
  /** Both set only when the calendar asked for, and may see, booking details. */
  outsidePublishedHours?: boolean;
  onHold?: boolean;
  dayOfWeek?: string;
  localStartTime?: string;
  localEndTime?: string;
  /** #997 Phase 2 — server-precomputed status-grid tooltip data; only
   * populated when the calendar requested `includeAppointmentDetails`. */
  overlappingAppointments?: OverlappingAppointmentMeta[];
}

export interface AllocationRequest {
  isAuto: boolean;
  slots?: string[];
  useRequestedSlots?: boolean;
  /** Reject (409) if the event already has confirmed slots — sent by the
   * Allocate Slots dialog so a stale tab can't silently replace another
   * tab's allocation. Reschedule flows omit it. */
  initialAllocation?: boolean;
  /** #1012 — reschedule stale-tab precondition. */
  expectedTentativeSlotCount?: number;
  /** the expert's explicit "place what fits now". Only ever sent
   * on the second attempt, after the server has said how many sessions fit. */
  allowPartial?: boolean;
  /** sent when the mentorship already holds sessions; the server
   * derives the same answer and appends the next cycle either way. */
  topUp?: boolean;
  /**
   * The expert explicitly accepting the stored times as-is. Honoured
   * server-side only for the event's expert or a privileged caller —
   * a learner cannot assert times outside someone else's schedule.
   */
  override?: boolean;
  /** The zone the page shows times in, for a refusal that names one. */
  displayZone?: string;
}

/** What the allocate endpoints actually return in `data`: the created (or
 * approved) Appointment rows. Kept loose — callers only read identity. */
export interface AllocatedAppointmentDto {
  id: string;
  [key: string]: unknown;
}

export interface AllocationResponse {
  success: boolean;
  data?: AllocatedAppointmentDto[];
  error?: string;
  /** Structured code from the server (NO_AVAILABILITY, PERIOD_ENDED, etc.). */
  errorCode?: string;
  /** On a 409 TIMES_TAKEN: the session starts (ISO) someone else took. */
  takenSlotStarts?: string[];
  /** HTTP status of the failed response — 409 means "allocated elsewhere". */
  httpStatus?: number;
  /** #1206 — set on success when fewer sessions were placed than the plan
   * requires, and on a SLOT_SHORTAGE refusal (`placeableSessions`) to say how
   * many a partial attempt would place. Counts are whole sessions. */
  partial?: boolean;
  placedSessions?: number;
  requiredSessions?: number;
  unplacedSessions?: number;
  placeableSessions?: number;
  /** On a class's SLOT_SHORTAGE: what the search found, and the dates it could not fill. */
  shortPlan?: ShortClassPlan;
  /** An auto-schedule that placed nothing: the plan is whole, or nothing more fits. */
  noChange?: boolean;
  /** The approval is waiting on a pay order. */
  awaitingPayment?: boolean;
  /** When the pay-link minted by this call stops being payable. */
  payExpiresAt?: Date | null;
}

export interface AllocationCallOptions {
  isAuto?: boolean;
  useRequestedSlots?: boolean;
  initialAllocation?: boolean;
  /** #1012 — reschedule stale-tab precondition. */
  expectedTentativeSlotCount?: number;
  /** Sent as the Idempotency-Key header; the server replays the original
   * batch for a repeated key instead of double-booking (#837). */
  idempotencyKey?: string;
  /** #1206 — allocate the sessions that fit instead of refusing them all. */
  allowPartial?: boolean;
  /** #1766 — the event already holds sessions; append the next cycle. */
  topUp?: boolean;
  /** The expert explicitly accepting the stored times as-is. */
  override?: boolean;
  /** The zone the page shows times in, for a refusal that names one. */
  displayZone?: string;
}

export interface ValidationResponse {
  success: boolean;
  data?: SlotConflictResult;
  error?: string;
  /** HTTP status of a failed answer; absent when the fetch itself threw. #1705 */
  httpStatus?: number;
}

/**
 * A fetch that threw never got an HTTP answer, so the outcome is unknown:
 * the request may have landed. Browser error text ("Failed to fetch",
 * "Load failed") names nothing the expert can act on and is Sentry's.
 */
export const REQUEST_INDETERMINATE_ERROR =
  "Couldn't reach the server — check your connection, then look for the times before retrying.";

/**
 * True when a fetch died because the CALLER cancelled it — an aborted signal
 * or the AbortError it raises. Nothing to fix and nothing to alert on
 * (FAMILIARISE_WEB-4J, #1703 QA-4). A bare "Failed to fetch" is NOT read as
 * an abort: offline looks the same, and that must still reach Sentry.
 */
export function isAbortedFetch(
  error: unknown,
  signal?: AbortSignal | null,
): boolean {
  if (signal?.aborted) return true;
  return error instanceof Error && error.name === "AbortError";
}

/** The browser's TypeError for a request that never got an answer. */
export function isNetworkFailure(error: unknown): boolean {
  return (
    error instanceof TypeError &&
    /^(Failed to fetch|Load failed|NetworkError)/.test(error.message)
  );
}

/**
 * AllocationService - Pure API Client for Event Slot Management
 *
 * Handles all HTTP communication for slot allocation, validation,
 * and related operations. This is a pure API client with no business logic.
 *
 * Features:
 * - Slot allocation for consultations, mentorships, webinars, classes
 * - Slot validation with conflict and availability checking
 * - Expert data and availability fetching
 * - Appointment querying
 * - Consistent error handling and response format
 *
 * @example
 * ```ts
 * // Allocate slots
 * const result = await AllocationService.allocateSlots(
 *   "consultation",
 *   consultationId,
 *   slots,
 *   { isAuto: false }
 * );
 *
 * // Validate slots
 * const validation = await AllocationService.validateSlots(
 *   "mentorship",
 *   mentorshipId,
 *   slots
 * );
 * ```
 */
export class AllocationService {
  /**
   * Defensive JSON read shared by the validate endpoints: edge 504s/HTML
   * error pages throw out of response.json(). Null means "no usable body" —
   * callers answer with the HTTP status instead of a SyntaxError string.
   */
  private static async readValidationBody(
    response: Response,
  ): Promise<{ error?: string; data?: SlotConflictResult } | null> {
    try {
      return await response.json();
    } catch {
      return null;
    }
  }

  /**
   * Shared PATCH for all four allocate endpoints.
   */
  private static async patchAllocation(
    url: string,
    request: AllocationRequest,
    fallbackError: string,
    idempotencyKey?: string,
  ): Promise<AllocationResponse> {
    try {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
      };
      if (idempotencyKey) {
        headers["Idempotency-Key"] = idempotencyKey;
      }

      const response = await fetch(url, {
        method: "PATCH",
        headers,
        body: JSON.stringify(request),
      });

      // The error body is not always JSON — edge 504s/HTML under spikes throw
      // out of response.json(). Parse defensively but ALWAYS propagate the
      // HTTP status, so callers can still take the 409/allocated-elsewhere
      // branch instead of reporting a status-less network error. A 2xx with
      // an unreadable or malformed body must NOT report success: the allocate
      // routes always return `{ data: [...] }`, so a body without it is a
      // failure, not an empty booking.
      let data: {
        error?: string;
        errorCode?: string;
        data?: AllocatedAppointmentDto[];
        partial?: boolean;
        placedSessions?: number;
        requiredSessions?: number;
        unplacedSessions?: number;
        placeableSessions?: number;
        noChange?: boolean;
        awaitingPayment?: boolean;
        payExpiresAt?: string | null;
      } = {};
      let parseFailed = false;
      try {
        data = await response.json();
      } catch {
        parseFailed = true;
        data = {};
      }

      if (!response.ok) {
        // A 5xx with no sentence is the edge giving up (504) or a crash: the
        // allocation may have committed underneath, so say so (#1696).
        const fallback =
          response.status >= 500 ? OUTCOME_UNKNOWN_MESSAGE : fallbackError;
        return {
          success: false,
          error: data.error || fallback,
          errorCode: data.errorCode ?? codeOf(data),
          takenSlotStarts: takenSlotStartsOf(data),
          httpStatus: response.status,
          // a shortage the expert can still act on.
          placeableSessions: data.placeableSessions,
          requiredSessions: data.requiredSessions,
          shortPlan: shortPlanOf(data),
        };
      }

      if (parseFailed || !Array.isArray(data.data)) {
        return {
          success: false,
          error: parseFailed
            ? `Could not read the allocation response (HTTP ${response.status}). Please try again.`
            : fallbackError,
          errorCode: "VALIDATION_ERROR",
          httpStatus: response.status,
        };
      }

      return {
        success: true,
        data: data.data,
        partial: data.partial,
        placedSessions: data.placedSessions,
        requiredSessions: data.requiredSessions,
        unplacedSessions: data.unplacedSessions,
        noChange: data.noChange === true,
        awaitingPayment: data.awaitingPayment === true,
        payExpiresAt: payExpiresAtOf(data.payExpiresAt),
      };
    } catch (error) {
      console.error(`Allocation request failed (${url}):`, error);
      reportSentryError(error, {
        subsystem: "client",
        tags: { feature: "scheduling" },
      });
      return { success: false, error: REQUEST_INDETERMINATE_ERROR };
    }
  }

  /**
   * One POST shared by the four validate endpoints: only the path, the log
   * label, and the fallback sentence differ. (The four public wrappers used
   * to carry full copies of this body — 4×41 duplicated lines.)
   */
  private static async postForValidation(
    endpoint: string,
    slots: string[],
    logLabel: string,
    fallbackError: string,
  ): Promise<ValidationResponse> {
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ slots }),
      });

      const data = await this.readValidationBody(response);
      if (!data) {
        return {
          success: false,
          error: `Could not read the validation response (HTTP ${response.status}). Please try again.`,
          httpStatus: response.status,
        };
      }

      if (!response.ok) {
        return {
          success: false,
          error: data.error || fallbackError,
          httpStatus: response.status,
        };
      }

      // A 2xx with no payload proves nothing about the slots: fail closed.
      if (!data.data) {
        return { success: false, error: fallbackError };
      }

      return { success: true, data: data.data };
    } catch (error) {
      console.error(`Error validating ${logLabel} slots:`, error);
      reportSentryError(error, {
        subsystem: "scheduling",
        op: "scheduling",
      });
      return { success: false, error: REQUEST_INDETERMINATE_ERROR };
    }
  }

  /**
   * Validates slots for consultations
   */
  static async validateConsultationSlots(
    consultationId: string,
    slots: string[],
  ): Promise<ValidationResponse> {
    return this.postForValidation(
      `/api/bookings/consultations/${consultationId}/validate`,
      slots,
      "consultation",
      "Failed to validate consultation slots",
    );
  }

  /**
   * Validates slots for mentorships
   */
  static async validateMentorshipSlots(
    mentorshipId: string,
    slots: string[],
  ): Promise<ValidationResponse> {
    return this.postForValidation(
      `/api/bookings/mentorships/${mentorshipId}/validate`,
      slots,
      "mentorship",
      "Failed to validate mentorship slots",
    );
  }

  /**
   * Generic allocation method that routes to the appropriate endpoint
   */
  static async allocateSlots(
    eventType: "consultation" | "mentorship" | "webinar" | "class",
    eventId: string,
    slots: CalendarInterval[],
    allocationOptions?: AllocationCallOptions,
  ): Promise<AllocationResponse> {
    // Fail closed before the Zod 400 — mock/hand-crafted PKs (e.g.
    // mock0801-appt-pending) are legal Prisma String @ids but rejected by
    // eventIdSchema. The user gets friendly copy; the offending id rides
    // to Sentry, never to the toast.
    if (!isEventIdFormat(eventId)) {
      reportSentryError(
        new Error(`Allocation refused: event id failed format check`),
        {
          subsystem: "client",
          tags: { feature: "scheduling" },
          extra: { eventType, eventId },
        },
      );
      return {
        success: false,
        error:
          "This booking can't be scheduled as shown. Please reload and try again.",
        errorCode: "VALIDATION_ERROR",
      };
    }

    const slotStrings = slots.map((slot) => slot.startTime.toISOString());

    // Build the request object consistently for all event types. Auto mode
    // omits `slots` entirely — the server discovers them (#997 Phase 1).
    const request: AllocationRequest = {
      isAuto: allocationOptions?.isAuto || false,
      slots: allocationOptions?.isAuto ? undefined : slotStrings,
      useRequestedSlots: allocationOptions?.useRequestedSlots,
      initialAllocation: allocationOptions?.initialAllocation,
      expectedTentativeSlotCount: allocationOptions?.expectedTentativeSlotCount,
      allowPartial: allocationOptions?.allowPartial,
      topUp: allocationOptions?.topUp,
      override: allocationOptions?.override,
      displayZone: allocationOptions?.displayZone,
    };

    const paths = {
      consultation: "consultations",
      mentorship: "mentorships",
      webinar: "webinars",
      class: "classes",
    } as const;

    const path = paths[eventType];
    if (!path) {
      return {
        success: false,
        error: "Invalid event type",
      };
    }

    return this.patchAllocation(
      `/api/bookings/${path}/${eventId}/allocate`,
      request,
      `Failed to allocate ${eventType} slots`,
      allocationOptions?.idempotencyKey,
    );
  }

  /**
   * Validates slots for classes
   */
  static async validateClassSlots(
    classId: string,
    slots: string[],
  ): Promise<ValidationResponse> {
    return this.postForValidation(
      `/api/bookings/classes/${classId}/validate`,
      slots,
      "class",
      "Failed to validate class slots",
    );
  }

  /**
   * Validates slots for webinars
   */
  static async validateWebinarSlots(
    webinarId: string,
    slots: string[],
  ): Promise<ValidationResponse> {
    return this.postForValidation(
      `/api/bookings/webinars/${webinarId}/validate`,
      slots,
      "webinar",
      "Failed to validate webinar slots",
    );
  }

  /**
   * Generic validation method that routes to the appropriate service
   */
  static async validateSlots(
    eventType: "consultation" | "mentorship" | "webinar" | "class",
    eventId: string,
    slots: CalendarInterval[],
  ): Promise<ValidationResponse> {
    const slotStrings = slots.map((slot) => slot.startTime.toISOString());

    switch (eventType) {
      case "consultation":
        return this.validateConsultationSlots(eventId, slotStrings);

      case "mentorship":
        return this.validateMentorshipSlots(eventId, slotStrings);

      case "class":
        return this.validateClassSlots(eventId, slotStrings);

      case "webinar":
        return this.validateWebinarSlots(eventId, slotStrings);

      default:
        return {
          success: false,
          error: "Validation not supported for this event type",
        };
    }
  }

  /**
   * Fetches expert data
   */
  static async fetchExpertData(expertId: string) {
    try {
      const response = await fetch(`/api/user/experts/${expertId}`);

      if (!response.ok) {
        // Carry the status onto the thrown Error (message/instanceof
        // unchanged) so the catch below can tell a 4xx business answer
        // (expert not found/forbidden) from a real 5xx/network fault.
        throw Object.assign(new Error("Failed to fetch expert data"), {
          httpStatus: response.status,
        });
      }

      const { data } = await response.json();
      return data;
    } catch (error) {
      console.error("Error fetching expert data:", error);
      const httpStatus =
        error && typeof error === "object" && "httpStatus" in error
          ? (error as { httpStatus?: number }).httpStatus
          : undefined;
      const expected =
        typeof httpStatus === "number" && httpStatus >= 400 && httpStatus < 500;
      reportSentryError(error, {
        subsystem: "client",
        op: "scheduling",
        expected,
        extra: { expertId, httpStatus },
      });
      throw error;
    }
  }

  /**
   * Fetches expert availability slots (weekly and custom)
   */
  private static buildAvailabilitySlotsUrl(
    expertId: string,
    startDate: Date,
    endDate: Date,
    timezone?: string,
    includeAppointmentDetails?: boolean,
    learnerUserId?: string,
    options?: AvailabilityContext,
  ): string {
    const tz =
      timezone ||
      (typeof Intl !== "undefined"
        ? Intl.DateTimeFormat().resolvedOptions().timeZone
        : undefined) ||
      "UTC";
    const params = new URLSearchParams({
      startDateInUtc: startDate.toISOString(),
      endDateInUtc: endDate.toISOString(),
      timezone: tz,
    });
    if (includeAppointmentDetails) {
      params.set("includeAppointmentDetails", "true");
    }
    if (learnerUserId) {
      params.set("learnerUserId", learnerUserId);
    }
    if (options?.webinarId) {
      params.set("webinarId", options.webinarId);
    }
    if (options?.classId) {
      params.set("classId", options.classId);
    }
    if (options?.mentorshipId) {
      params.set("mentorshipId", options.mentorshipId);
      if (options.releasing) params.set("releasing", options.releasing);
    }
    if (options?.proposals) params.set("proposals", "1");
    if (options?.coHostClosed) params.set("coHostClosed", "1");
    if (options?.lead && options.lead.purpose !== "book") {
      params.set("purpose", options.lead.purpose);
      if (options.lead.unpaid) params.set("unpaid", "1");
    }
    return `/api/scheduling/availability-with-allocation/${expertId}?${params}`;
  }

  static async fetchAvailabilitySlots(
    expertId: string,
    startDate: Date,
    endDate: Date,
    /**
     * Explicit timezone override. If omitted we fall back to the browser's
     * locale (when running on the client) and finally to "UTC".  This keeps
     * the API response aligned with the user's calendar view.
     */
    timezone?: string,
    /**
     * #997 Phase 2 — requests the server-computed status grid's per-interval
     * `overlappingAppointments` tooltip metadata + "orphan booked slot"
     * synthesis. The route re-checks ownership server-side regardless of
     * this flag (it's an opt-in signal, not the authorization itself) — the
     * learner/trials calendars never pass it, so their response shape is
     * unchanged.
     */
    includeAppointmentDetails?: boolean,
    /**
     * Whose calendar is being booked. The allocator counts this user's bookings
     * with ANY expert as occupied, so without it the grid paints cells green
     * that allocation then rejects. The route re-checks that the caller may read
     * this user's calendar.
     */
    learnerUserId?: string,
    /**
     * #1164 — skip the browser's HTTP cache for this request. The route now
     * answers `private, max-age=30`, which is right for navigation and polling
     * and wrong immediately after a mutation: the
     * post-allocation refetch would be served the pre-allocation body and the
     * expert would not see the slots they just booked.
     */
    bypassHttpCache?: boolean,
    /**
     * #1319 PR 9 — the previous response's ETag. The route recomputes its
     * change marker in one indexed read and answers 304 when nothing this grid
     * depends on has moved, so an unchanged 60s poll costs one statement
     * instead of eight. Skipped on the bypass path: that caller just mutated
     * and wants the body regardless.
     */
    ifNoneMatch?: string | null,
    /**
     * Webinar/class context folds in ACCEPTED co-hosts; a mentorship id adds
     * the plan's weekly/day limit overlay.
     */
    options?: AvailabilityContext,
  ) {
    if (!expertId) {
      throw new Error("Expert ID is required");
    }

    try {
      const url = AllocationService.buildAvailabilitySlotsUrl(
        expertId,
        startDate,
        endDate,
        timezone,
        includeAppointmentDetails,
        learnerUserId,
        options,
      );
      // Sending a conditional header makes fetch treat the request as
      // `no-store` (Fetch spec §4.6), so the browser's own 30s freshness
      // shortcut no longer short-circuits it. That is the trade: one cheap
      // round trip that ends in 304, in exchange for never repainting from a
      // body the browser may have evicted.
      // #1723 — also send X-Availability-If-None-Match so the route still
      // sees the validator if a CDN/proxy strips or rewrites If-None-Match.
      const conditional =
        !bypassHttpCache && ifNoneMatch
          ? {
              headers: {
                "If-None-Match": ifNoneMatch,
                "X-Availability-If-None-Match": ifNoneMatch,
              },
            }
          : undefined;
      // With no validator of its own (the first read of a mount) the browser
      // revalidates its stored copy with the server instead of painting it.
      const response = await fetch(
        url,
        bypassHttpCache
          ? { cache: "no-store" }
          : (conditional ?? { cache: "no-cache" }),
      );
      // 304 — the marker says nothing this grid reads has changed. The caller
      // keeps the state it already has; no body was sent to parse.
      if (response.status === 304) {
        // Discriminated: the 304 branch carries NO arrays, so a caller that
        // forgets to check `notModified` cannot mistake it for an empty week.
        return { etag: ifNoneMatch ?? null, notModified: true as const };
      }
      if (!response.ok) {
        const errorData = await response.json();
        // The status and code ride on the error so the catch can tell a
        // refusal (a 403 the route answered on purpose) from a fault.
        throw new ApiResponseError(
          errorData.error || "Failed to fetch availability slots",
          {
            status: response.status,
            code: errorData.code,
            detail: errorData,
            retryAfterMs: retryAfterMsFromHeaders(response.headers),
          },
        );
      }
      const result = await response.json();
      const { data: slotsByDate } = result;
      const quota = gridQuotaSchema.safeParse(result.quota);

      // Flatten the grouped-by-date slots into a single array
      const allSlots: RawAvailabilityApiSlot[] = (
        Object.values(slotsByDate) as RawAvailabilityApiSlot[][]
      ).flat();

      return {
        weekly: allSlots.filter((s) => s.type === "WEEKLY"),
        custom: allSlots.filter((s) => s.type === "CUSTOM"),
        // Runs with no window of their own: time to keep clear of, never cells to offer.
        coHostClosed: allSlots.filter((s) => s.hostClosed === true),
        quota: quota.success ? quota.data : null,
        leadMs: typeof result.leadMs === "number" ? result.leadMs : null,
        proposals: proposedTimesOf(result.proposals),
        etag: response.headers.get("ETag"),
        notModified: false as const,
      };
    } catch (error) {
      console.error("Error fetching availability slots:", error);
      // A refusal is the route's answer; the caller toasts it and nobody is
      // paged (FAMILIARISE_WEB-3Z).
      if (!isExpectedRefusal(error)) {
        reportSentryError(error, {
          subsystem: "client",
          op: "scheduling",
          extra: {
            expertId,
            httpStatus:
              error instanceof ApiResponseError ? error.status : undefined,
          },
        });
      }
      throw error;
    }
  }

  /**
   * This event's own sessions, so the grid paints them "This booking" rather
   * than someone else's "Booked".
   */
  static async fetchEventSlots(
    eventType: "consultation" | "mentorship" | "webinar" | "class",
    eventId: string,
    expertProfileId: string,
    /** Lets the caller cancel on unmount; an aborted read is not a fault. */
    signal?: AbortSignal,
  ) {
    try {
      const params = new URLSearchParams({
        type: eventType.toUpperCase(),
        expertProfileId,
      });

      // Add the appropriate ID parameter based on event type
      if (eventType === "webinar") {
        params.append("webinarId", eventId);
      } else if (eventType === "class") {
        params.append("classId", eventId);
      } else if (eventType === "mentorship") {
        params.append("mentorshipId", eventId);
      } else if (eventType === "consultation") {
        params.append("consultationId", eventId);
      }

      const response = await fetch(`/api/scheduling/appointments?${params}`, {
        signal,
      });

      if (!response.ok) {
        // See fetchExpertData: httpStatus lets the catch distinguish a
        // 4xx business answer from a real fault without changing the thrown
        // Error's message/shape.
        throw Object.assign(new Error("Failed to fetch event slots"), {
          httpStatus: response.status,
        });
      }

      const { data } = await response.json();
      return { data: data || [] };
    } catch (error) {
      if (isAbortedFetch(error, signal)) {
        // The page moved on mid-read: the same quiet "nothing known" the
        // hook degrades to, minus the Sentry event (FAMILIARISE_WEB-4J).
        return { data: [] };
      }
      console.error("Error fetching event slots:", error);
      const httpStatus =
        error && typeof error === "object" && "httpStatus" in error
          ? (error as { httpStatus?: number }).httpStatus
          : undefined;
      // Offline is expected (info), not an alert; a 5xx or a parse fault is.
      const expected =
        (typeof httpStatus === "number" &&
          httpStatus >= 400 &&
          httpStatus < 500) ||
        isNetworkFailure(error);
      reportSentryError(error, {
        subsystem: "client",
        op: "scheduling",
        expected,
        extra: { eventType, eventId, httpStatus },
      });
      throw error;
    }
  }
}
