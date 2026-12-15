import type { ModerationActionType } from "@prisma/client";
import { AlertTriangle, CheckCircle2 } from "lucide-react";
import { z } from "zod";

import {
  moderationSideEffectsSchema,
  type ModerationLatestAction,
  type ModerationReport,
  type ModerationReportAction,
  type ModerationReportDetail,
  type ModerationSideEffects,
} from "@/lib/backoffice/moderation-schemas";
import { isKeyOf } from "@/lib/labels/backoffice-labels";
import { formatOperatorInstant } from "@/lib/time/operator-zone";

/** A decision route's answer: the side effects it reports, or the route's own refusal copy. */
const decisionResultSchema = z.object({
  sideEffects: moderationSideEffectsSchema.optional(),
});
export async function readDecisionResult(res: Response, failure: string) {
  const json: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    const refusal = z.object({ error: z.string() }).safeParse(json);
    throw new Error(refusal.success ? refusal.data.error : failure);
  }
  const parsed = decisionResultSchema.safeParse(json);
  return parsed.success ? parsed.data : {};
}

export const formatDate = (dateString: string) =>
  formatOperatorInstant(dateString);

/** Every `ModerationActionType` value, in plain words. */
const ACTION_TYPE_LABELS: Record<ModerationActionType, string> = {
  WARNING_ISSUED: "Warning issued",
  CONTENT_REMOVED: "Content removed",
  USER_SUSPENDED: "Suspended",
  USER_BANNED: "Banned",
  PROFILE_UNVERIFIED: "Profile unverified",
  NO_ACTION: "No action",
  USER_REINSTATED: "Reinstated",
  REVIEW_REMOVED: "Review removed",
  REVIEW_REPLY_REMOVED: "Review reply removed",
  REVIEW_EXCLUDED_FROM_AGGREGATE: "Review excluded from rating",
  FEEDBACK_EXCLUDED_FROM_AGGREGATE: "Feedback excluded from rating",
  REVIEW_RESTORED: "Review restored",
  REVIEW_REPLY_RESTORED: "Review reply restored",
  RATING_REINSTATED: "Rating counted again",
};

export const humaniseActionType = (actionType: string): string =>
  isKeyOf(ACTION_TYPE_LABELS, actionType)
    ? ACTION_TYPE_LABELS[actionType]
    : "Moderation action";

/** Statuses the decision route still accepts; anything else answers 409. */
const OPEN_REPORT_STATUSES = new Set<string>([
  "PENDING",
  "UNDER_REVIEW",
  "ESCALATED",
]);
export const isOpenReport = (report: { status: string }) =>
  OPEN_REPORT_STATUSES.has(report.status);

type TitledReport = Pick<
  ModerationReport | ModerationReportDetail,
  "type" | "targetUser" | "review" | "streamChannelCid"
>;

/** Names the thing that was reported, never the report's row id. */
export function reportTitle(report: TitledReport): {
  primary: string;
  secondary?: string;
} {
  switch (report.type) {
    case "PROFILE":
      return { primary: `Profile of ${report.targetUser.name ?? "Unknown"}` };
    case "REVIEW": {
      const expertName =
        report.review?.expertProfile.user.name ?? "Unknown expert";
      const rating = report.review?.rating;
      const excerpt = report.review?.reviewDescription?.slice(0, 60) ?? "";
      return {
        primary: `Review of ${expertName}${
          rating !== undefined ? ` · ${rating}★` : ""
        }`,
        secondary: excerpt || undefined,
      };
    }
    case "MESSAGE": {
      const cid = report.streamChannelCid;
      const lastSegment = cid?.split(":").pop() ?? cid;
      return { primary: `Message in ${lastSegment ?? "an unknown channel"}` };
    }
    default:
      return { primary: `Account of ${report.targetUser.name ?? "Unknown"}` };
  }
}

/** "Banned" and "suspended until X" are different states of the same column. */
export function describeEnforcementState(target: {
  banned?: boolean | null;
  banExpires?: string | null;
}): string | null {
  if (!target.banned) return null;
  if (!target.banExpires) return "Banned";
  return `Suspended until ${formatDate(target.banExpires)}`;
}

/** A null relation is a departed account; a null name is merely an unnamed one. */
export function actorName(
  takenBy: { name: string | null } | null | undefined,
): string {
  if (!takenBy) return "a departed staff member";
  return takenBy.name ?? "an unnamed staff member";
}

/** A reject's ending of the expert's unpaid sales, count by count. */
const UNPAID_SALE_COUNTS = [
  ["payLinksClosed", "unpaid links closed"],
  ["requestsDeclined", "requests declined"],
  ["trialHoldsReleased", "trial holds released"],
  ["seatsReleased", "unpaid seats released"],
] as const;

function unpaidSalesLines(sideEffects: ModerationSideEffects): string[] {
  const lines = UNPAID_SALE_COUNTS.flatMap(([key, label]) =>
    sideEffects[key] === undefined ? [] : [`${label}: ${sideEffects[key]}`],
  );
  if (sideEffects.salesKept) {
    lines.push(`sales left open for their payment: ${sideEffects.salesKept}`);
  }
  if (sideEffects.unpaidSales === "failed") {
    lines.push("unpaid sales: not ended yet, it is retried automatically");
  } else if (sideEffects.unpaidSales === "gave_up") {
    lines.push("unpaid sales: retries stopped");
  }
  return lines;
}

/** The outcomes an action wrote, named for display; a field it did not write is not shown. */
function sideEffectLines(sideEffects: ModerationSideEffects | null): string[] {
  if (!sideEffects) return [];
  const lines: string[] = [];
  if (sideEffects.stream) lines.push(`chat: ${sideEffects.stream}`);
  if (sideEffects.sessionsRevoked !== undefined) {
    lines.push(`sessions revoked: ${sideEffects.sessionsRevoked}`);
  }
  if (sideEffects.earningsHeld !== undefined) {
    lines.push(`earnings held: ${sideEffects.earningsHeld}`);
  }
  if (sideEffects.profilesUnverified !== undefined) {
    lines.push(`profiles unverified: ${sideEffects.profilesUnverified}`);
  }
  lines.push(...unpaidSalesLines(sideEffects));
  if (sideEffects.reviewRemoved) lines.push("review removed: yes");
  if (sideEffects.cancellations?.engagementsCancelled !== undefined) {
    lines.push(
      `engagements cancelled: ${sideEffects.cancellations.engagementsCancelled}`,
    );
  }
  if (sideEffects.cancellations?.refundsIssued !== undefined) {
    lines.push(`refunds issued: ${sideEffects.cancellations.refundsIssued}`);
  }
  if (sideEffects.collaborationsRemoved?.length) {
    lines.push(
      `collaborations removed: ${sideEffects.collaborationsRemoved.length}`,
    );
  }
  if (sideEffects.collaboratorRevocation) {
    lines.push(
      `collaborator revocation: ${sideEffects.collaboratorRevocation}`,
    );
  }
  if (sideEffects.notification) {
    lines.push(`notification: ${sideEffects.notification}`);
  }
  if (sideEffects.errors?.length)
    lines.push(`errors: ${sideEffects.errors.join(", ")}`);
  return lines;
}

/** What is still true about the account when the chat half of an action never applied. */
const CHAT_GAP_BY_ACTION: Partial<Record<ModerationActionType, string>> = {
  USER_BANNED:
    "the ban did not reach chat: the account's existing chat access still works and it has not been deactivated",
  USER_SUSPENDED:
    "the suspension did not reach chat: the account's existing chat access still works",
  CONTENT_REMOVED:
    "the message was not deleted: it is still visible in the conversation",
  USER_REINSTATED:
    "chat access was not restored: the account still cannot connect to chat",
};

export const describeChatGap = (actionType: string) =>
  (isKeyOf(CHAT_GAP_BY_ACTION, actionType)
    ? CHAT_GAP_BY_ACTION[actionType]
    : undefined) ?? "the chat side of this action did not apply";

export const enforcementIncomplete = (
  sideEffects: ModerationSideEffects | null | undefined,
) => sideEffects?.stream === "failed" || sideEffects?.stream === "gave_up";

/** The stored record of what the latest action did, and what it did not reach. */
export function EnforcementSummary({
  action,
}: Readonly<{ action: ModerationLatestAction | ModerationReportAction }>) {
  const sideEffects = action.sideEffects;
  const incomplete = enforcementIncomplete(sideEffects);
  const cancelled = sideEffects?.cancellations?.engagementsCancelled ?? 0;
  const refunded = sideEffects?.cancellations?.refundsIssued ?? 0;

  return (
    <div
      className={`rounded-lg border p-4 ${
        incomplete ? "border-destructive/50 bg-destructive/10" : "bg-muted"
      }`}
    >
      <div className="flex items-center gap-2">
        {incomplete ? (
          <AlertTriangle className="h-4 w-4 text-destructive" aria-hidden />
        ) : (
          <CheckCircle2 className="h-4 w-4 text-muted-foreground" aria-hidden />
        )}
        <p className="text-sm font-medium">
          {humaniseActionType(action.actionType)},{" "}
          {formatDate(action.createdAt)}
        </p>
      </div>
      {incomplete && (
        <p className="mt-2 text-sm text-destructive">
          Enforcement incomplete: {describeChatGap(action.actionType)}.
          {sideEffects?.stream === "gave_up"
            ? " Automatic retries have stopped; apply this by hand."
            : " It is retried automatically."}
        </p>
      )}
      <ul className="mt-2 space-y-0.5 text-xs text-muted-foreground">
        {sideEffects?.sessionsRevoked !== undefined && (
          <li>{sideEffects.sessionsRevoked} session(s) revoked</li>
        )}
        {(cancelled > 0 || refunded > 0) && (
          <li>
            {cancelled} appointment(s) cancelled, {refunded} refund(s) issued
          </li>
        )}
        {sideEffects?.earningsHeld !== undefined && (
          <li>{sideEffects.earningsHeld} earning(s) held</li>
        )}
        {sideEffects?.reviewRemoved && <li>Review removed</li>}
        {sideEffects?.stream && <li>Chat enforcement: {sideEffects.stream}</li>}
        {sideEffects?.notification && (
          <li>Notification: {sideEffects.notification}</li>
        )}
      </ul>
      {sideEffects?.errors?.length ? (
        <ul className="mt-2 space-y-0.5 text-xs text-destructive">
          {sideEffects.errors.map((e) => (
            <li key={e}>{e}</li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

/** Every action taken on the report, oldest first, with who took it and what it did. */
export function ActionHistory({
  actions,
}: Readonly<{ actions: ModerationReportDetail["actions"] }>) {
  if (actions.length === 0) {
    return <p className="text-sm text-muted-foreground">No action yet.</p>;
  }
  return (
    <ul className="space-y-2">
      {actions.map((action) => {
        const lines = sideEffectLines(action.sideEffects);
        return (
          <li key={action.id} className="text-sm">
            <p>
              {humaniseActionType(action.actionType)} by{" "}
              {actorName(action.takenBy)}, {formatDate(action.createdAt)}
            </p>
            {action.notes && (
              <p className="whitespace-pre-wrap break-words text-muted-foreground">
                {action.notes}
              </p>
            )}
            {lines.length > 0 && (
              <p className="text-xs text-muted-foreground">
                {lines.join(", ")}
              </p>
            )}
          </li>
        );
      })}
    </ul>
  );
}
