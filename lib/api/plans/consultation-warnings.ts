import type { OfferingPlanStatus } from "@prisma/client";
import prisma from "@/lib/prisma";
import {
  consultationPublishWarnings,
  type FeasibilityReason,
} from "@/lib/booking/feasibility";
import { reportSentryError } from "@/lib/observability/report";

/**
 * The hours warning for a consultation the save left published. A draft has
 * none, and a failed read answers none: the plan is already saved.
 */
export async function publishedConsultationWarnings(plan: {
  status?: OfferingPlanStatus;
  consultantProfileId?: string;
  durationInHours?: number;
}): Promise<FeasibilityReason[]> {
  if (
    plan.status !== "PUBLISHED" ||
    !plan.consultantProfileId ||
    !plan.durationInHours
  ) {
    return [];
  }
  try {
    return await consultationPublishWarnings(prisma, {
      consultantProfileId: plan.consultantProfileId,
      sessionMinutes: Math.round(plan.durationInHours * 60),
    });
  } catch (error) {
    reportSentryError(error, {
      subsystem: "plans",
      op: "consultation-publish-warnings",
      extra: { consultantProfileId: plan.consultantProfileId },
    });
    return [];
  }
}
