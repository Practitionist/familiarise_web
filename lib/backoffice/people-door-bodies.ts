/**
 * The bodies the people screens send to their audited doors. One builder per
 * door, so a contract test can post exactly what a control sends. Pure.
 */

import type { ModerationActionType } from "@prisma/client";

/** A moderation action: the one reason is the audit row's and the action's note. */
export function moderationActionBody(input: {
  actionType: ModerationActionType;
  reason: string;
  suspensionDays?: number;
  /** The word as typed, for an action that cancels bookings. */
  confirm?: string;
}) {
  return {
    actionType: input.actionType,
    notes: input.reason,
    reason: input.reason,
    ...(input.actionType === "USER_SUSPENDED" && input.suspensionDays
      ? { suspensionDays: input.suspensionDays }
      : {}),
    ...(input.confirm ? { confirm: input.confirm } : {}),
  };
}

/** Lifting a ban; the reason is also kept on the moderation row. */
export function unbanBody(input: { reason: string }) {
  return { reason: input.reason };
}

/** A verification decision: the applicant reads `applicantReason` unless it is an approval; the audit row keeps `reason`. */
export function verificationReviewBody(input: {
  status: "APPROVED" | "REJECTED" | "NEEDS_INFO";
  reason: string;
  applicantReason?: string;
  documentFeedback?: {
    documentId: string;
    isValid: boolean;
    issue?: string;
  }[];
}) {
  const asks = input.status !== "APPROVED";
  return {
    status: input.status,
    reason: input.reason,
    ...(asks && input.applicantReason?.trim()
      ? { rejectionReason: input.applicantReason.trim() }
      : {}),
    ...(input.documentFeedback?.length
      ? { documentFeedback: input.documentFeedback }
      : {}),
  };
}

/** Taking a public review down from a report's page; the report's ground goes into the author's notice. */
export const reviewRemovalBody = (reason: string, reportId?: string) => ({
  reason,
  ...(reportId ? { reportId } : {}),
});

/** A newsletter send: a test goes to the sender and needs no reason, a warm-up goes to the most recent N. */
export function broadcastSendBody(input: {
  mode: "test" | "warmup" | "all";
  subject: string;
  htmlBody: string;
  reason?: string;
  audience: Record<string, unknown>;
  warmupLimit: number;
}) {
  return {
    mode: input.mode,
    subject: input.subject,
    htmlBody: input.htmlBody,
    ...(input.reason ? { reason: input.reason } : {}),
    ...(input.mode === "test" ? {} : { audience: input.audience }),
    ...(input.mode === "warmup" ? { limit: input.warmupLimit } : {}),
  };
}
