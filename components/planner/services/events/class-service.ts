/**
 * Service for managing classes
 */

import { toast } from "@/hooks/use-toast";
import { requireJsonResponse } from "@/lib/fetch-helpers";
import { ClassEvent } from "@/types/planner-events";
import {
  eventStatusPayload,
  positioningPayload,
  priceToPaise,
  recordingPayload,
} from "@/components/planner/services/shared/plan-payload";
import { ClassRequestBody, ClassContentInput } from "../types";

export class ClassService {
  /**
   * Check if a class title already exists for an expert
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
        `/api/bookings/classes/check-duplicate-title?${params}`,
      );
      if (!response.ok) {
        await requireJsonResponse(
          response,
          "Failed to check for duplicate class titles",
        );
      }

      const { isDuplicate } = await response.json();
      return isDuplicate;
    } catch (error) {
      console.error("[ClassService.checkDuplicateTitle] Error:", error);
      return false;
    }
  }

  /**
   * Fetch classes for an expert
   * API returns topics as string[] - no transformation needed
   */
  static async fetchClasses(
    expertId: string,
    startDate?: Date,
    endDate?: Date,
  ): Promise<ClassEvent[]> {
    try {
      const params = new URLSearchParams({
        expertProfileId: expertId,
      });

      if (startDate && endDate) {
        params.append("startDate", startDate.toISOString());
        params.append("endDate", endDate.toISOString());
      }

      const response = await fetch(`/api/bookings/classes?${params}`);
      if (!response.ok) {
        await requireJsonResponse(response, "Failed to fetch classes");
      }

      const { data } = await response.json();
      // API returns topics as strings, just add type discriminant
      return data.map((classEvent: ClassEvent) => ({
        ...classEvent,
        type: "class" as const,
      }));
    } catch (error) {
      console.error("[ClassService.fetchClasses] Error:", error);
      throw error;
    }
  }

  /**
   * Save class data
   * API handles topic creation/lookup - just send topic names
   */
  static async saveClass(
    classData: Partial<ClassEvent>,
    expertId: string,
    startDate?: string | null,
    organizationId?: string,
  ): Promise<ClassEvent> {
    try {
      const title = classData.classPlan?.title;
      const planId = classData.classPlan?.id ?? "";
      const isUpdate = !!planId;
      const classId = classData.id ?? "";

      // Check for duplicate title; only the expert may ask about their own plans.
      if (title && !organizationId) {
        const isDuplicate = await this.checkDuplicateTitle(
          title,
          expertId,
          planId,
        );
        if (isDuplicate) {
          throw new Error(
            `A class with title "${title}" already exists. Please use a different title.`,
          );
        }
      }

      const endpoint = "/api/bookings/classes/crud-with-plan";
      const method = isUpdate ? "PATCH" : "POST";

      const topicNames = classData.classPlan?.topics ?? [];
      const requestBody = this.buildRequestBody(
        classData,
        expertId,
        topicNames,
        isUpdate,
        planId,
        classId,
        startDate,
      );

      const response = await fetch(endpoint, {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...requestBody, organizationId }),
      });

      if (!response.ok) {
        await requireJsonResponse(
          response,
          `Failed to ${isUpdate ? "update" : "create"} class`,
        );
      }

      const { data: classEvent } = await response.json();
      return { ...classEvent, type: "class" as const };
    } catch (error) {
      console.error("[ClassService.saveClass] Error:", error);
      throw error;
    }
  }

  /**
   * Delete a class
   */
  static async deleteClass(classId: string): Promise<boolean> {
    try {
      const response = await fetch(`/api/bookings/classes/${classId}`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
      });

      if (!response.ok) {
        await requireJsonResponse(response, "Failed to delete class");
      }

      return true;
    } catch (error) {
      console.error("[ClassService.deleteClass] Error:", error);
      throw error;
    }
  }

  // Private helper methods

  /**
   * Build request body for API
   * API accepts topic names directly - no ID conversion needed
   */
  static buildRequestBody(
    classData: Partial<ClassEvent>,
    expertId: string,
    topicNames: string[],
    isUpdate: boolean,
    planId: string,
    classId: string,
    startDate?: string | null,
  ): ClassRequestBody & {
    sessionDurationInHours?: number;
  } {
    const plan = classData.classPlan;

    if (!plan && isUpdate) {
      throw new Error(
        "Internal error: Class plan data is missing during update.",
      );
    }

    const defaultRecording = recordingPayload(plan);
    const recordingFields = isUpdate
      ? {
          ...(plan?.recordingEnabled !== undefined
            ? { recordingEnabled: plan.recordingEnabled }
            : {}),
        }
      : {
          recordingEnabled: defaultRecording.recordingEnabled,
        };

    // Build base payload with required fields
    const basePayload = {
      title: plan?.title ?? "",
      description: plan?.description ?? "",
      // The form edits rupees; the API takes paise.
      pricePaise: priceToPaise(plan?.price),
      durationInMonths: plan?.durationInMonths ?? 1,
      sessionsPerWeek: plan?.sessionsPerWeek ?? 1,
      sessionDurationInHours: plan?.sessionDurationInHours,
      waitlistEnabled: plan?.waitlistEnabled,
      // A cleared size reaches here undefined, which JSON drops; null resets it.
      waitlistMax: plan?.waitlistMax ?? null,
      screenShare: plan?.screenShare,
      // A cleared minimum reaches here undefined, which JSON drops; null resets it.
      minSeats: plan?.minSeats ?? null,
      ...recordingFields,
      emailSupport: plan?.emailSupport,
      language: plan?.language ?? undefined,
      level: plan?.level ?? undefined,
      prerequisites: plan?.prerequisites ?? undefined,
      materialProvided: plan?.materialProvided ?? undefined,
      learningOutcomes: plan?.learningOutcomes,
      ...positioningPayload(plan ?? {}),
      topics: topicNames,
      classContents: plan?.classContents?.map((content) => ({
        id: content.id,
        title: content.title,
        description: content.description,
        contentType: content.contentType,
        contentUrl: content.contentUrl,
        order: content.order,
        hoursAllotted: content.hoursAllotted,
        sectionLabel: content.sectionLabel,
        outcomes: content.outcomes,
      })),
      expertProfileId: expertId,
      startDate: startDate,
      lateJoinUntilSession: plan?.lateJoinUntilSession ?? null,
      lateJoinersGetPastRecordings: plan?.lateJoinersGetPastRecordings ?? false,
      // #1527 — Save draft must never publish: the route defaults to SCHEDULED.
      ...eventStatusPayload(classData.status),
    };

    if (isUpdate) {
      return {
        ...basePayload,
        // Absent unless the host edited it, so a stale form never moves capacity.
        ...(plan?.maxParticipants !== undefined
          ? { maxParticipants: plan.maxParticipants }
          : {}),
        id: planId,
        classId: classId || undefined,
      };
    }

    return { ...basePayload, maxParticipants: plan?.maxParticipants ?? 1 };
  }

  /**
   * Format class contents for API submission
   */
  static formatClassContents(
    classContents: ClassContentInput[],
    _classPlanId: string,
    _now: Date,
  ): ClassContentInput[] {
    return classContents.map((content, index) => ({
      id: content.id ?? `temp-${index}`,
      title: content.title,
      description: content.description,
      contentType: content.contentType ?? null,
      contentUrl: content.contentUrl ?? null,
      order: content.order,
      hoursAllotted: content.hoursAllotted,
    }));
  }

  /**
   * Show success toast for class operations
   */
  static showSuccessToast(title: string, isUpdate: boolean): void {
    const action = isUpdate ? "Updated" : "Created";
    toast({
      title: "Success",
      description: `${action} class "${title}" successfully`,
    });
  }
}
