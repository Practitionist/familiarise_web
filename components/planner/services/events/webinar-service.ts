/**
 * Service for managing webinars
 */

import { toast } from "@/hooks/use-toast";
import { requireJsonResponse } from "@/lib/fetch-helpers";
import { WebinarEvent } from "@/types/planner-events";
import {
  eventStatusPayload,
  positioningPayload,
  priceToPaise,
  recordingPayload,
} from "@/components/planner/services/shared/plan-payload";
import { WebinarRequestBody } from "../types";

export class WebinarService {
  /**
   * Check if a webinar title already exists for an expert
   */
  static async checkDuplicateTitle(
    title: string,
    expertId: string,
    excludeId: string = "",
  ): Promise<boolean> {
    try {
      const params = new URLSearchParams({
        title,
        expertProfileId: expertId,
      });
      if (excludeId) {
        params.append("excludeId", excludeId);
      }

      const response = await fetch(
        `/api/bookings/webinars/check-duplicate-title?${params}`,
      );
      if (!response.ok) {
        await requireJsonResponse(
          response,
          "Failed to check for duplicate webinar titles",
        );
      }

      const { isDuplicate } = await response.json();
      return isDuplicate;
    } catch (error) {
      console.error("[WebinarService.checkDuplicateTitle] Error:", error);
      return false;
    }
  }

  /**
   * Fetch webinars for an expert
   * API returns topics as string[] - no transformation needed
   */
  static async fetchWebinars(
    expertId: string,
    startDate?: Date,
    endDate?: Date,
  ): Promise<WebinarEvent[]> {
    try {
      const params = new URLSearchParams({
        expertProfileId: expertId,
      });

      if (startDate && endDate) {
        params.append("startDate", startDate.toISOString());
        params.append("endDate", endDate.toISOString());
      }

      const response = await fetch(`/api/bookings/webinars?${params}`);
      if (!response.ok) {
        await requireJsonResponse(response, "Failed to fetch webinars");
      }

      const { data } = await response.json();
      // API returns topics as strings and scheduledAt computed, just add type discriminant
      return data.map((webinar: WebinarEvent) => ({
        ...webinar,
        type: "webinar" as const,
        // Compute scheduledAt from appointment slots
        scheduledAt: webinar.appointment?.occurrences?.[0]?.startsAt
          ? new Date(webinar.appointment.occurrences[0].startsAt)
          : undefined,
      }));
    } catch (error) {
      console.error("[WebinarService.fetchWebinars] Error:", error);
      throw error;
    }
  }

  /**
   * Save webinar data
   * API handles topic creation/lookup - just send topic names
   */
  static async saveWebinar(
    webinarData: Partial<WebinarEvent>,
    scheduledAt: string | Date | null | undefined,
    expertId: string,
    organizationId?: string,
  ): Promise<WebinarEvent> {
    try {
      const title = webinarData.webinarPlan?.title;
      const planId = webinarData.webinarPlan?.id ?? "";
      const isUpdate = !!planId;
      const webinarId = webinarData.id ?? "";

      // Check for duplicate title; only the expert may ask about their own plans.
      if (title && !organizationId) {
        const isDuplicate = await this.checkDuplicateTitle(
          title,
          expertId,
          planId,
        );
        if (isDuplicate) {
          throw new Error(
            `A webinar with title "${title}" already exists. Please use a different title.`,
          );
        }
      }

      const endpoint = "/api/bookings/webinars/crud-with-plan";
      const method = isUpdate ? "PATCH" : "POST";

      const scheduledAtDate = this.parseScheduledDate(scheduledAt);
      const topicNames = webinarData.webinarPlan?.topics ?? [];
      const requestBody = this.buildRequestBody(
        webinarData,
        expertId,
        topicNames,
        scheduledAtDate,
        isUpdate,
        planId,
        webinarId,
      );

      const response = await fetch(endpoint, {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...requestBody, organizationId }),
      });

      if (!response.ok) {
        await requireJsonResponse(
          response,
          `Failed to ${isUpdate ? "update" : "create"} webinar`,
        );
      }

      const { data: webinar } = await response.json();
      return { ...webinar, type: "webinar" as const };
    } catch (error) {
      console.error("[WebinarService.saveWebinar] Error:", error);
      throw error;
    }
  }

  /**
   * Delete a webinar
   */
  static async deleteWebinar(webinarId: string): Promise<boolean> {
    try {
      const response = await fetch(`/api/bookings/webinars/${webinarId}`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
      });

      if (!response.ok) {
        await requireJsonResponse(response, "Failed to delete webinar");
      }

      return true;
    } catch (error) {
      console.error("[WebinarService.deleteWebinar] Error:", error);
      throw error;
    }
  }

  // Private helper methods

  private static parseScheduledDate(
    scheduledAt: string | Date | null | undefined,
  ): Date | null {
    if (!scheduledAt) return null;

    if (typeof scheduledAt === "string") {
      return new Date(scheduledAt);
    } else if (scheduledAt instanceof Date) {
      return scheduledAt;
    }
    return null;
  }

  /**
   * Build request body for API
   * API accepts topic names directly - no ID conversion needed
   */
  static buildRequestBody(
    webinarData: Partial<WebinarEvent>,
    expertId: string,
    topicNames: string[],
    scheduledAtDate: Date | null,
    isUpdate: boolean,
    planId: string,
    webinarId: string,
  ): WebinarRequestBody {
    const plan = webinarData.webinarPlan;
    const defaultRecording = recordingPayload(plan);
    const recordingFields = isUpdate
      ? {
          ...(plan?.recordingEnabled !== undefined
            ? { recordingEnabled: plan.recordingEnabled }
            : {}),
          ...(plan?.shareRecordingsWithAllAttendees !== undefined
            ? {
                shareRecordingsWithAllAttendees:
                  plan.shareRecordingsWithAllAttendees,
              }
            : {}),
        }
      : {
          recordingEnabled: defaultRecording.recordingEnabled,
          shareRecordingsWithAllAttendees:
            plan?.shareRecordingsWithAllAttendees ?? false,
        };

    // Build base payload with required fields
    const basePayload = {
      title: plan?.title ?? "",
      description: plan?.description ?? undefined,
      // The form edits rupees; the API takes paise.
      pricePaise: priceToPaise(plan?.price),
      durationInHours: plan?.durationInHours ?? 1,
      waitlistEnabled: plan?.waitlistEnabled,
      // A cleared size reaches here undefined, which JSON drops; null resets it.
      waitlistMax: plan?.waitlistMax ?? null,
      screenShare: plan?.screenShare,
      // A cleared minimum reaches here undefined, which JSON drops; null resets it.
      minSeats: plan?.minSeats ?? null,
      ...recordingFields,
      language: plan?.language ?? undefined,
      level: plan?.level ?? undefined,
      prerequisites: plan?.prerequisites ?? undefined,
      materialProvided: plan?.materialProvided ?? undefined,
      learningOutcomes: plan?.learningOutcomes,
      ...positioningPayload(plan ?? {}),
      topics: topicNames,
      expertProfileId: expertId,
      scheduledAt: scheduledAtDate,
      // #1527 — Save draft must never publish: the route defaults to SCHEDULED.
      ...eventStatusPayload(webinarData.status),
    };

    if (isUpdate) {
      return {
        ...basePayload,
        // Absent unless the host edited it, so a stale form never moves capacity.
        ...(plan?.maxParticipants !== undefined
          ? { maxParticipants: plan.maxParticipants }
          : {}),
        id: planId,
        webinarId: webinarId || undefined,
      };
    }

    return { ...basePayload, maxParticipants: plan?.maxParticipants ?? 1 };
  }

  /**
   * Show success toast for webinar operations
   */
  static showSuccessToast(title: string, isUpdate: boolean): void {
    const action = isUpdate ? "Updated" : "Created";
    toast({
      title: "Success",
      description: `${action} webinar "${title}" successfully`,
    });
  }
}
