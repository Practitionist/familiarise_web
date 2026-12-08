"use client";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { useState } from "react";
import { formatDistanceToNow } from "date-fns";
import {
  keepPreviousData,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { FilterBar } from "@/components/dashboard/FilterBar";
import { Input } from "@/components/ui/input";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";

import {
  ResponsiveModal,
  ResponsiveModalContent,
  ResponsiveModalDescription,
  ResponsiveModalFooter,
  ResponsiveModalHeader,
  ResponsiveModalTitle,
} from "@/components/ui/responsive-modal";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { PageHeader } from "@/components/dashboard/PageScaffold";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { userRoleLabel } from "@/lib/labels/personal-dashboard";
import { reportReasonLabel } from "@/lib/labels/report-reasons";
import { formatReportReference } from "@/lib/moderation/report-reference";
import { humanizeEnum } from "@/lib/ui/tone";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Flag,
  CheckCircle2,
  XCircle,
  Star,
  MessageSquare,
  User,
  FileText,
  ThumbsDown,
  Loader2,
  RefreshCw,
  AlertTriangle,
  Trash2,
  ShieldOff,
  LifeBuoy,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { useToast } from "@/hooks/use-toast";
import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { z } from "zod";
import {
  moderationReportDetailSchema,
  moderationReportsPageSchema,
  moderationReviewsPageSchema,
  moderationSideEffectsSchema,
  moderationStatsBodySchema,
  type ModerationLatestAction,
  type ModerationReport as ModerationReportItem,
  type ModerationReportDetail as ModerationReportDetailWithContext,
  type ModerationSideEffects,
} from "@/lib/backoffice/moderation-schemas";
import { readListBody } from "@/lib/backoffice/money-list-schemas";
import { moderationReportStatus } from "@/lib/labels/backoffice-labels";
import { formatOperatorInstant } from "@/lib/time/operator-zone";
import { PersonCell } from "@/components/dashboard/backoffice/PersonCell";
import { TablePagination } from "@/components/dashboard/TablePagination";
import { usePageWithinTotal } from "@/components/dashboard/shared/paged-list-filters";
import {
  OpenReportCaseDialog,
  ReportCaseLink,
} from "@/components/dashboard/shared/ReportSupportCase";
import {
  moderationActionBody,
  reviewRemovalBody,
  unbanBody,
} from "@/lib/backoffice/people-door-bodies";

type ModerationReport = ModerationReportItem;

/** A door's answer: the side effects it reports, or the route's own refusal copy. */
const doorResultSchema = z.object({
  sideEffects: moderationSideEffectsSchema.optional(),
});
async function readDoorResult(res: Response, failure: string) {
  const json: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    const refusal = z.object({ error: z.string() }).safeParse(json);
    throw new Error(refusal.success ? refusal.data.error : failure);
  }
  const parsed = doorResultSchema.safeParse(json);
  return parsed.success ? parsed.data : {};
}

const PAGE_SIZE = 20;

const getTypeIcon = (type: string) => {
  switch (type.toLowerCase()) {
    case "review":
      return <Star className="h-4 w-4" />;
    case "profile":
      return <User className="h-4 w-4" />;
    case "message":
    case "chat":
      return <MessageSquare className="h-4 w-4" />;
    default:
      return <FileText className="h-4 w-4" />;
  }
};

const formatDate = (dateString: string) => formatOperatorInstant(dateString);

/**
 * #1300 — every `ModerationActionType` value, in plain words. The queue used
 * to show `USER_BANNED` verbatim in the one place that is supposed to tell a
 * moderator what already happened.
 */
const ACTION_TYPE_LABELS: Record<string, string> = {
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
};

type ConfirmKey =
  | "DISMISS"
  | "WARN"
  | "REMOVE_CONTENT"
  | "EXCLUDE_REVIEW_AGGREGATE"
  | "SUSPEND"
  | "BAN"
  | "UNBAN";

const CONFIRM_COPY: Record<
  ConfirmKey,
  {
    title: string;
    description: string;
    confirmLabel: string;
    tone: "default" | "destructive";
  }
> = {
  DISMISS: {
    title: "Dismiss this report?",
    description: "The report closes with no action against the account.",
    confirmLabel: "Dismiss",
    tone: "default",
  },
  WARN: {
    title: "Warn {name}?",
    description: "The account gets a warning notice; nothing else changes.",
    confirmLabel: "Send warning",
    tone: "default",
  },
  REMOVE_CONTENT: {
    title: "Remove the reported content?",
    description: "The message or review is taken down and the author is told.",
    confirmLabel: "Remove content",
    tone: "destructive",
  },
  EXCLUDE_REVIEW_AGGREGATE: {
    title: "Exclude this review from the rating?",
    description:
      "The review stays visible but no longer counts in the expert's score.",
    confirmLabel: "Exclude",
    tone: "default",
  },
  SUSPEND: {
    title: "Suspend {name} for {days} days?",
    description:
      "The account loses access until the suspension ends, and its upcoming appointments are cancelled.",
    confirmLabel: "Suspend account",
    tone: "destructive",
  },
  BAN: {
    title: "Ban {name}?",
    description:
      "Permanent until an admin lifts it: the account loses access and chat, and its upcoming appointments are cancelled.",
    confirmLabel: "Ban account",
    tone: "destructive",
  },
  UNBAN: {
    title: "Lift the ban on {name}?",
    description:
      "The account can sign in again and its chat access is restored.",
    confirmLabel: "Lift ban",
    tone: "default",
  },
};

const confirmTitle = (key: ConfirmKey, name: string, days: number) =>
  CONFIRM_COPY[key].title
    .replace("{name}", name)
    .replace("{days}", String(days));

const humaniseActionType = (actionType: string): string =>
  ACTION_TYPE_LABELS[actionType] ?? "Moderation action";

const relativeDate = (dateString: string) =>
  formatDistanceToNow(new Date(dateString), { addSuffix: true });

/**
 * #1300 — the report card was titled with a truncated report id
 * (`bd5c586a...`), which names the row in the database and nothing a
 * moderator is looking for. This names the thing that was reported.
 */
function reportTitle(report: ModerationReport): {
  primary: string;
  secondary?: string;
} {
  switch (report.type) {
    case "PROFILE":
      return { primary: `Profile · ${report.targetUser.name ?? "Unknown"}` };
    case "REVIEW": {
      const consultantName =
        report.review?.consultantProfile.user.name ?? "Unknown expert";
      const rating = report.review?.rating;
      const excerpt = report.review?.reviewDescription?.slice(0, 60) ?? "";
      return {
        primary: `Review of ${consultantName}${
          rating !== undefined ? ` · ${rating}★` : ""
        }`,
        secondary: excerpt || undefined,
      };
    }
    case "MESSAGE": {
      const cid = report.streamChannelCid;
      const lastSegment = cid?.split(":").pop() ?? cid;
      return { primary: `Message · ${lastSegment ?? "unknown channel"}` };
    }
    default:
      return { primary: `Account · ${report.targetUser.name ?? "Unknown"}` };
  }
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
    lines.push("unpaid sales: not ended yet, the retry sweep re-runs it");
  } else if (sideEffects.unpaidSales === "gave_up") {
    lines.push("unpaid sales: retry gave up");
  }
  return lines;
}

/**
 * #1300 — the fixed-shape fields of `ModerationSideEffects`, rendered only
 * when the action actually wrote them. Reading the object's own keys (rather
 * than a hardcoded list) would show internal field names nobody wrote
 * intentionally for display; this instead names exactly the outcomes
 * `lib/moderation/side-effects.ts` produces.
 */
function sideEffectLines(sideEffects: ModerationSideEffects | null): string[] {
  if (!sideEffects) return [];
  const lines: string[] = [];
  if (sideEffects.stream) lines.push(`Stream: ${sideEffects.stream}`);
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

/**
 * The enforcement suffix shown beside a target's role. Extracted from a nested
 * ternary (Sonar S3358): "banned" and "suspended until X" are different states,
 * not two branches of one, and reading them as a lookup makes that plain.
 */
function describeEnforcementState(target: {
  banned?: boolean | null;
  banExpires?: string | null;
}): string {
  if (!target.banned) return "";
  if (!target.banExpires) return " • banned";
  return ` • suspended until ${formatDate(target.banExpires)}`;
}

/** Statuses the action route still accepts; anything else answers 409. */
const OPEN_REPORT_STATUSES = new Set<string>([
  "PENDING",
  "UNDER_REVIEW",
  "ESCALATED",
]);

const REPORT_STATUS_FILTERS = [
  { value: "PENDING", label: "Pending" },
  { value: "UNDER_REVIEW", label: "Under review" },
  { value: "ESCALATED", label: "Escalated" },
  { value: "ACTION_TAKEN", label: "Action taken" },
  { value: "DISMISSED", label: "Dismissed" },
] as const;

/**
 * What is still true about the target when the Stream half of an action never
 * landed (#1270). Written for the moderator, not for the log: "stream: failed"
 * on its own does not tell an admin that the account they just banned can still
 * message the person who reported it.
 */
const STREAM_GAP_BY_ACTION: Record<string, string> = {
  USER_BANNED:
    "the ban did NOT reach chat — the account's existing chat token still works and it has not been deactivated",
  USER_SUSPENDED:
    "the suspension did NOT reach chat — the account's existing chat token still works",
  CONTENT_REMOVED:
    "the message was NOT deleted — it is still visible in the conversation",
  USER_REINSTATED:
    "chat access was NOT restored — the account still cannot connect to chat",
};

const describeStreamGap = (actionType: string) =>
  STREAM_GAP_BY_ACTION[actionType] ??
  "the Stream side of this action did not land";

const enforcementIncomplete = (
  sideEffects: ModerationSideEffects | null | undefined,
) => sideEffects?.stream === "failed" || sideEffects?.stream === "gave_up";

/**
 * The persisted record of what an action actually did. `sideEffects` has been
 * written since #693 and read by nothing, which is how a ban that never reached
 * Stream looked identical to one that did.
 */
function EnforcementSummary({
  action,
}: Readonly<{ action: ModerationLatestAction }>) {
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
          <AlertTriangle className="h-4 w-4 text-destructive" />
        ) : (
          <CheckCircle2 className="h-4 w-4 text-green-600 dark:text-green-400" />
        )}
        <Label className="text-sm font-medium">
          {humaniseActionType(action.actionType)} —{" "}
          {formatDate(action.createdAt)}
        </Label>
      </div>
      {incomplete && (
        <p className="mt-2 text-sm text-destructive">
          Enforcement incomplete: {describeStreamGap(action.actionType)}.
          {sideEffects?.stream === "gave_up"
            ? " Automatic retries have been exhausted; this needs to be applied by hand."
            : " It will be retried automatically."}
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

/**
 * #1300 — the report drawer showed one truncated id and nothing about who had
 * acted on it. This is the full history from
 * `GET /api/staff/moderation/reports/[reportId]`, oldest first, so a
 * moderator opening a report with three prior actions can read them in the
 * order they happened rather than guessing from the single latest one.
 */
/** A null relation is a departed account; a null name is merely an unnamed one. */
function actorName(
  takenBy: { name: string | null } | null | undefined,
): string {
  if (!takenBy) return "a departed staff member";
  return takenBy.name ?? "an unnamed staff member";
}

function ActionAuditTrail({
  actions,
  status,
  onRetry,
}: Readonly<{
  actions: ModerationReportDetailWithContext["actions"];
  status: "pending" | "error" | "success";
  onRetry: () => void;
}>) {
  if (status === "pending") {
    return (
      <p className="text-sm text-muted-foreground">Loading audit trail…</p>
    );
  }
  if (status === "error") {
    return (
      <p className="text-sm text-destructive">
        The audit trail could not be loaded.{" "}
        <button type="button" className="underline" onClick={onRetry}>
          Retry
        </button>
      </p>
    );
  }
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
              {humaniseActionType(action.actionType)} —{" "}
              {actorName(action.takenBy)} — {formatDate(action.createdAt)}
              {action.notes ? ` — ${action.notes}` : ""}
            </p>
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

/** A report unlocks no chat on its own; staff open a support case from it instead. */
function ReportSupportCaseSection({
  linkedCase,
  basePath,
  canOpen,
  onOpen,
}: Readonly<{
  linkedCase: ModerationReport["supportCase"];
  basePath: string;
  canOpen: boolean;
  onOpen: () => void;
}>) {
  if (!linkedCase && !canOpen) return null;
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border p-3">
      <div>
        <Label className="text-sm font-medium">Support case</Label>
        <p className="text-xs text-muted-foreground">
          {linkedCase
            ? "Chat access, if needed, is requested on this case."
            : "No case yet. Open one for the reporter to work this report with them."}
        </p>
      </div>
      {linkedCase ? (
        <ReportCaseLink basePath={basePath} supportCase={linkedCase} />
      ) : (
        <Button type="button" variant="outline" size="sm" onClick={onOpen}>
          <LifeBuoy className="mr-2 h-4 w-4" />
          Open support case
        </Button>
      )}
    </div>
  );
}

export function ModerationPage() {
  const { can, basePath } = useBackofficeCapability();
  const [activeTab, setActiveTab] = useState("reports");
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedReport, setSelectedReport] =
    useState<ModerationReportItem | null>(null);
  // Keyed by report so closing one report never reopens the dialog on the next.
  const [caseDialogReportId, setCaseDialogReportId] = useState<string | null>(
    null,
  );
  const [moderationNote, setModerationNote] = useState("");
  const [suspensionDays, setSuspensionDays] = useState(7);
  // #1270 — a report whose enforcement half-failed leaves the PENDING queue the
  // moment it is actioned, so without a way to look at resolved reports the
  // persisted failure was unreachable from this page.
  const [statusFilter, setStatusFilter] = useState("PENDING");
  const [reportsPage, setReportsPage] = useState(1);
  const [reviewsPage, setReviewsPage] = useState(1);

  const { toast } = useToast();
  const queryClient = useQueryClient();

  // Fetch moderation stats
  const {
    data: stats,
    isPending: loadingStats,
    isFetching: fetchingStats,
    refetch: refetchStats,
  } = useQuery({
    queryKey: ["staff-moderation-stats"],
    queryFn: async () => {
      const response = await fetch("/api/staff/moderation/stats");
      // The counters sit inside the route's `stats` envelope; the schema is the route's own.
      const body = await readListBody(
        response,
        moderationStatsBodySchema,
        "Failed to fetch stats",
      );
      return body.stats;
    },
  });

  // Fetch moderation reports
  const {
    data: reportsData,
    isPlaceholderData: reportsPlaceholder,
    isPending: loadingReports,
    isFetching: fetchingReports,
    isError: reportsError,
    refetch: refetchReports,
  } = useQuery({
    queryKey: [
      "staff-moderation-reports",
      statusFilter,
      searchQuery,
      reportsPage,
    ],
    queryFn: async () => {
      const params = new URLSearchParams({
        status: statusFilter,
        page: String(reportsPage),
        limit: String(PAGE_SIZE),
      });
      if (searchQuery) params.set("search", searchQuery);
      const response = await fetch(`/api/staff/moderation/reports?${params}`);
      return readListBody(
        response,
        moderationReportsPageSchema,
        "Failed to fetch reports",
      );
    },
    placeholderData: keepPreviousData,
  });
  const reports = reportsData?.reports ?? [];
  const canModerateUsers =
    can("users.moderate") &&
    (reportsData?.capabilities?.canModerateUsers ?? false);

  // Fetch reviews
  const {
    data: reviewsData,
    isPlaceholderData: reviewsPlaceholder,
    isPending: loadingReviews,
    isFetching: fetchingReviews,
    isError: reviewsError,
    refetch: refetchReviews,
  } = useQuery({
    queryKey: ["staff-moderation-reviews", reviewsPage],
    queryFn: async () => {
      const params = new URLSearchParams({
        page: String(reviewsPage),
        limit: String(PAGE_SIZE),
      });
      const response = await fetch(`/api/staff/moderation/reviews?${params}`);
      return readListBody(
        response,
        moderationReviewsPageSchema,
        "Failed to fetch reviews",
      );
    },
    placeholderData: keepPreviousData,
  });
  const reviews = reviewsData?.reviews ?? [];
  // Only a page's own answer may clamp it, not the previous page's placeholder.
  usePageWithinTotal(
    reportsPage,
    setReportsPage,
    reportsPlaceholder ? undefined : reportsData?.pagination.total,
    PAGE_SIZE,
  );
  usePageWithinTotal(
    reviewsPage,
    setReviewsPage,
    reviewsPlaceholder ? undefined : reviewsData?.pagination.total,
    PAGE_SIZE,
  );

  const {
    data: selectedReportDetail,
    status: selectedReportDetailStatus,
    refetch: refetchSelectedReportDetail,
  } = useQuery({
    queryKey: ["staff-moderation-report-detail", selectedReport?.id],
    queryFn: async (): Promise<ModerationReportDetailWithContext> => {
      const response = await fetch(
        `/api/staff/moderation/reports/${selectedReport?.id}`,
      );
      const body = await readListBody(
        response,
        moderationReportDetailSchema,
        "Failed to fetch report detail",
      );
      return body.report;
    },
    enabled: !!selectedReport,
  });

  const isRefreshing = fetchingStats || fetchingReports || fetchingReviews;

  const handleRefreshAll = () => {
    refetchStats();
    refetchReports();
    refetchReviews();
  };

  // Handle report action (dismiss or take action). UI verbs map to the
  // ModerationActionType enum the API validates against (#693).
  const REPORT_ACTION_TYPE = {
    DISMISS: "NO_ACTION",
    WARN: "WARNING_ISSUED",
    REMOVE_CONTENT: "CONTENT_REMOVED",
    EXCLUDE_REVIEW_AGGREGATE: "REVIEW_EXCLUDED_FROM_AGGREGATE",
    SUSPEND: "USER_SUSPENDED",
    BAN: "USER_BANNED",
  } as const;
  type ReportActionKey = keyof typeof REPORT_ACTION_TYPE;

  const reportActionMutation = useMutation({
    mutationFn: async ({
      reportId,
      action,
      reason,
    }: {
      reportId: string;
      action: ReportActionKey;
      /** The confirm dialog's reason: the audit row's, and the action's note with the moderator's. */
      reason: string;
    }) => {
      const response = await fetch(
        `/api/staff/moderation/reports/${reportId}/action`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(
            moderationActionBody({
              actionType: REPORT_ACTION_TYPE[action],
              reason,
              note: moderationNote,
              suspensionDays,
            }),
          ),
        },
      );
      // `stream` and `errors` say whether enforcement reached chat.
      return readDoorResult(response, "Failed to process action");
    },
    onSuccess: (data, { action }) => {
      const sideEffects = data?.sideEffects;
      const cancelled = sideEffects?.cancellations?.engagementsCancelled;
      const refunded = sideEffects?.cancellations?.refundsIssued;
      const detail =
        cancelled || refunded
          ? ` ${cancelled ?? 0} appointment(s) cancelled, ${refunded ?? 0} refund(s) issued.`
          : "";

      if (enforcementIncomplete(sideEffects)) {
        toast({
          title: "Action recorded — enforcement incomplete",
          description: `The decision was saved and ${describeStreamGap(REPORT_ACTION_TYPE[action])}. It will be retried automatically; the report now shows what landed.`,
          variant: "destructive",
        });
        // Move the queue to where the report just went, so the incomplete
        // enforcement is on screen instead of one filter away.
        setStatusFilter("ACTION_TAKEN");
      } else {
        toast({
          title: "Action Completed",
          description: `Report has been ${action === "DISMISS" ? "dismissed" : "processed"} successfully.${detail}`,
        });
      }

      setSelectedReport(null);
      setModerationNote("");
      setSuspensionDays(7);
      queryClient.invalidateQueries({
        queryKey: ["staff-moderation-reports"],
      });
      queryClient.invalidateQueries({ queryKey: ["staff-moderation-stats"] });
    },
    onError: (error) => {
      toast({
        title: "Couldn't apply the action",
        description:
          error instanceof Error ? error.message : "Failed to process action",
        variant: "destructive",
      });
    },
  });

  // Every decision is an audited door: it goes through a confirm with a written reason.
  const [confirmAction, setConfirmAction] = useState<
    ReportActionKey | "UNBAN" | null
  >(null);
  const handleReportAction = (action: ReportActionKey) =>
    setConfirmAction(action);

  /**
   * #1270 — lifting a ban. USER_BANNED deactivates the target on Stream, which
   * is permanent, so an admin who reversed a ban by hand left an account that
   * could sign in but never chat again.
   */
  const unbanMutation = useMutation({
    mutationFn: async ({
      reportId,
      reason,
    }: {
      reportId: string;
      reason: string;
    }) => {
      const response = await fetch(
        `/api/staff/moderation/reports/${reportId}/unban`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(unbanBody({ reason, note: moderationNote })),
        },
      );
      return readDoorResult(response, "Failed to lift the ban");
    },
    onSuccess: (data) => {
      if (enforcementIncomplete(data?.sideEffects)) {
        toast({
          title: "Ban lifted — chat not restored",
          description: `The account can sign in again, but ${describeStreamGap("USER_REINSTATED")}. It will be retried automatically.`,
          variant: "destructive",
        });
      } else {
        toast({
          title: "Ban lifted",
          description: "The account is reinstated and can use chat again.",
        });
      }
      setSelectedReport(null);
      setModerationNote("");
      queryClient.invalidateQueries({
        queryKey: ["staff-moderation-reports"],
      });
    },
    onError: (error) => {
      toast({
        title: "Couldn't lift the ban",
        description:
          error instanceof Error ? error.message : "Failed to lift the ban",
        variant: "destructive",
      });
    },
  });

  const busy = reportActionMutation.isPending || unbanMutation.isPending;

  interface ReportActionButton {
    key: ReportActionKey;
    label: string;
    icon: LucideIcon;
    variant: "outline" | "destructive";
    className?: string;
    disabled?: boolean;
  }

  /**
   * Which decisions are actually available on this report right now. A resolved
   * report offers none, because the route answers 409; Suspend and Ban are
   * withheld unless the server says this account holds `users.moderate`, rather
   * than being shown to every moderator and answering 403 on click.
   */
  const availableActions = (report: ModerationReport): ReportActionButton[] => {
    if (!OPEN_REPORT_STATUSES.has(report.status)) return [];
    const actions: ReportActionButton[] = [
      {
        key: "DISMISS",
        label: "Dismiss",
        icon: CheckCircle2,
        variant: "outline",
        className: "text-green-600 dark:text-green-400",
      },
      { key: "WARN", label: "Warn", icon: XCircle, variant: "outline" },
    ];
    const canRemoveContent =
      Boolean(report.streamMessageId) ||
      (report.type === "REVIEW"
        ? Boolean(report.reviewId) && canModerateUsers
        : Boolean(report.reviewId));
    if (canRemoveContent) {
      actions.push({
        key: "REMOVE_CONTENT",
        label: "Remove content",
        icon: Trash2,
        variant: "outline",
      });
    }
    if (report.reviewId) {
      actions.push({
        key: "EXCLUDE_REVIEW_AGGREGATE",
        label: "Exclude from rating",
        icon: Flag,
        variant: "outline",
      });
    }
    if (canModerateUsers) {
      actions.push(
        {
          key: "SUSPEND",
          label: "Suspend",
          icon: XCircle,
          variant: "destructive",
          disabled: !Number.isFinite(suspensionDays),
        },
        { key: "BAN", label: "Ban", icon: XCircle, variant: "destructive" },
      );
    }
    return actions;
  };

  // Handle review deletion
  const deleteReviewMutation = useMutation({
    mutationFn: async ({
      reviewId,
      reason,
    }: {
      reviewId: string;
      reason: string;
    }) => {
      const response = await fetch(
        `/api/staff/moderation/reviews/${reviewId}`,
        {
          method: "DELETE",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(reviewRemovalBody(reason)),
        },
      );
      await readDoorResult(response, "Failed to delete review");
    },
    onSuccess: () => {
      toast({
        title: "Review Deleted",
        description: "The review has been removed",
      });

      queryClient.invalidateQueries({
        queryKey: ["staff-moderation-reviews"],
      });
      queryClient.invalidateQueries({ queryKey: ["staff-moderation-stats"] });
    },
    onError: (error) => {
      toast({
        title: "Couldn't delete the review",
        description:
          error instanceof Error ? error.message : "Failed to delete review",
        variant: "destructive",
      });
    },
  });

  // #997 secondary findings — search now happens server-side (debounced
  // above); `reports` is already the filtered set.

  return (
    <div className="space-y-6">
      <PageHeader
        title="Moderation"
        description="Reports and reviews waiting for a decision."
        actions={
          <Button
            variant="ghost"
            size="sm"
            onClick={handleRefreshAll}
            disabled={isRefreshing}
          >
            <RefreshCw
              className={`h-4 w-4 ${isRefreshing ? "animate-spin" : ""}`}
            />
          </Button>
        }
      />

      {/* Stats */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
        <Card>
          <CardContent className="p-4 flex items-center gap-4">
            <div className="p-2 rounded-lg bg-muted">
              <Flag className="h-5 w-5 text-foreground" />
            </div>
            <div>
              {loadingStats ? (
                <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
              ) : (
                <p className="text-2xl font-bold">
                  {stats?.pendingReports ?? 0}
                </p>
              )}
              <p className="text-sm text-muted-foreground">Pending Reports</p>
            </div>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="p-4 flex items-center gap-4">
            <div className="p-2 rounded-lg bg-muted">
              <Star className="h-5 w-5 text-foreground" />
            </div>
            <div>
              {loadingStats ? (
                <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
              ) : (
                <p className="text-2xl font-bold">
                  {stats?.pendingReviews ?? 0}
                </p>
              )}
              <p className="text-sm text-muted-foreground">Reported reviews</p>
            </div>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="p-4 flex items-center gap-4">
            <div className="p-2 rounded-lg bg-muted">
              <CheckCircle2 className="h-5 w-5 text-foreground" />
            </div>
            <div>
              {loadingStats ? (
                <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
              ) : (
                <p className="text-2xl font-bold">
                  {stats?.resolvedToday ?? 0}
                </p>
              )}
              <p className="text-sm text-muted-foreground">Resolved Today</p>
            </div>
          </CardContent>
        </Card>
      </div>

      {/* Tabs */}
      <Tabs value={activeTab} onValueChange={setActiveTab}>
        <TabsList>
          <TabsTrigger value="reports" className="gap-2">
            <Flag className="h-4 w-4" />
            Reports
            <Badge variant="secondary" className="ml-1">
              {stats?.pendingReports ?? 0}
            </Badge>
          </TabsTrigger>
          <TabsTrigger value="reviews" className="gap-2">
            <Star className="h-4 w-4" />
            Reported reviews
            <Badge variant="secondary" className="ml-1">
              {reviewsError && !reviewsData
                ? "—"
                : (reviewsData?.pagination.total ?? 0)}
            </Badge>
          </TabsTrigger>
        </TabsList>

        {/* Reports Tab */}
        <TabsContent value="reports" className="space-y-4">
          <Card>
            <CardContent className="space-y-3 p-4">
              <FilterBar
                search={{
                  label: "Search reports",
                  placeholder: "Search reports...",
                  value: searchQuery,
                  onChange: (value) => {
                    setSearchQuery(value);
                    setReportsPage(1);
                  },
                }}
                selects={[
                  {
                    key: "status",
                    label: "Status",
                    value: statusFilter,
                    options: [...REPORT_STATUS_FILTERS],
                    onChange: (value) => {
                      setStatusFilter(value);
                      setReportsPage(1);
                    },
                  },
                ]}
                canClear={Boolean(searchQuery) || statusFilter !== "PENDING"}
                onClear={() => {
                  setSearchQuery("");
                  setStatusFilter("PENDING");
                  setReportsPage(1);
                }}
              />
            </CardContent>
          </Card>

          {reportsError && !reportsData ? (
            <div className="flex flex-col items-center justify-center py-8 gap-3 text-center">
              <div className="flex items-center gap-2 text-destructive">
                <AlertTriangle className="h-5 w-5" />
                <span>Failed to load moderation reports.</span>
              </div>
              <Button
                variant="outline"
                size="sm"
                className="gap-2"
                onClick={() => refetchReports()}
              >
                <RefreshCw className="h-4 w-4" />
                Retry
              </Button>
            </div>
          ) : loadingReports ? (
            <div className="flex items-center justify-center py-8">
              <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
            </div>
          ) : reports.length === 0 ? (
            <p className="text-center text-muted-foreground py-8">
              No reports in this view
            </p>
          ) : (
            <div className="space-y-3">
              {reports.map((report) => {
                const title = reportTitle(report);
                return (
                  <Card
                    key={report.id}
                    className="cursor-pointer hover:shadow-md transition-shadow"
                    onClick={() => setSelectedReport(report)}
                  >
                    <CardContent className="p-4">
                      <div className="flex items-start justify-between">
                        <div className="flex items-start gap-3">
                          <div className="p-2 rounded-lg bg-muted text-foreground">
                            {getTypeIcon(report.type)}
                          </div>
                          <div>
                            <div className="flex flex-wrap items-center gap-2">
                              <p className="font-medium">{title.primary}</p>
                              <Badge variant="outline">
                                {humanizeEnum(report.type)}
                              </Badge>
                              <StatusBadge
                                {...moderationReportStatus(report.status)}
                              />
                              {report.contextSignals?.hasRefund && (
                                <Badge variant="secondary">Refund</Badge>
                              )}
                              {report.contextSignals?.hasOpenTicket && (
                                <Badge variant="secondary">Open support</Badge>
                              )}
                              {report.contextSignals?.hasDispute && (
                                <Badge variant="secondary">Dispute</Badge>
                              )}
                              {report.supportCase && (
                                <ReportCaseLink
                                  basePath={basePath}
                                  supportCase={report.supportCase}
                                />
                              )}
                            </div>
                            {title.secondary && (
                              <p className="text-sm text-muted-foreground mt-1 line-clamp-2">
                                {title.secondary}
                              </p>
                            )}
                            <div className="flex flex-wrap items-center gap-4 mt-2 text-xs text-muted-foreground">
                              <span>
                                Reported by{" "}
                                {report.reportedBy?.name || "Anonymous"} (
                                {report.reportedBy?.role ?? "unknown"})
                              </span>
                              <span className="flex items-center gap-1">
                                Against{" "}
                                {report.targetUser.name ||
                                  report.targetUser.email}{" "}
                                ({userRoleLabel(report.targetUser.role)})
                                {report.targetUser.banned && (
                                  <Badge
                                    variant="destructive"
                                    className="ml-1 px-1.5 py-0 text-[10px]"
                                  >
                                    banned
                                  </Badge>
                                )}
                              </span>
                              <span>
                                Reason: {reportReasonLabel(report.reason)}
                              </span>
                              {report.reportCount > 1 && (
                                <span>{report.reportCount} reports</span>
                              )}
                              <span
                                className="font-mono text-muted-foreground/70"
                                title={report.id}
                              >
                                #{report.id.slice(0, 8)}
                              </span>
                            </div>
                            <p className="mt-1 text-xs text-muted-foreground">
                              {report.actionCount > 0 && report.latestAction
                                ? `Last action: ${humaniseActionType(
                                    report.latestAction.actionType,
                                  )} by ${actorName(
                                    report.latestAction.takenBy,
                                  )} · ${relativeDate(
                                    report.latestAction.createdAt,
                                  )}`
                                : "No action yet"}
                            </p>
                            {enforcementIncomplete(
                              report.latestAction?.sideEffects,
                            ) && (
                              <p className="mt-2 flex items-center gap-1 text-xs text-destructive">
                                <AlertTriangle className="h-3 w-3" />
                                Enforcement incomplete —{" "}
                                {describeStreamGap(
                                  report.latestAction?.actionType ?? "",
                                )}
                              </p>
                            )}
                          </div>
                        </div>
                        <span className="text-xs text-muted-foreground/70">
                          {formatDate(report.createdAt)}
                        </span>
                      </div>
                    </CardContent>
                  </Card>
                );
              })}
            </div>
          )}
          {/* Kept mounted on an empty page, so the queue can always page back. */}
          {reportsData && reportsData.pagination.total > 0 && (
            <TablePagination
              page={reportsData.pagination.page}
              pageSize={reportsData.pagination.limit}
              total={reportsData.pagination.total}
              onPageChange={setReportsPage}
            />
          )}
        </TabsContent>

        {/* Reviews Tab */}
        <TabsContent value="reviews" className="space-y-4">
          {reviewsError && !reviewsData ? (
            <div className="flex flex-col items-center justify-center py-8 gap-3 text-center">
              <div className="flex items-center gap-2 text-destructive">
                <AlertTriangle className="h-5 w-5" />
                <span>Failed to load reviews.</span>
              </div>
              <Button
                variant="outline"
                size="sm"
                className="gap-2"
                onClick={() => refetchReviews()}
              >
                <RefreshCw className="h-4 w-4" />
                Retry
              </Button>
            </div>
          ) : loadingReviews ? (
            <div className="flex items-center justify-center py-8">
              <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
            </div>
          ) : reviews.length === 0 ? (
            <p className="text-center text-muted-foreground py-8">
              No reported reviews
            </p>
          ) : (
            <div className="space-y-3">
              {reviews.map((review) => {
                // Staff see who wrote an anonymous review; the public does not.
                const reviewerName = review.reviewer.name || "Removed user";
                const consultantName = review.consultant.name || "Expert";
                const latestModerationAction = review.moderationActions[0];

                return (
                  <Card key={review.id}>
                    <CardContent className="p-4">
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex min-w-0 items-start gap-3">
                          <Avatar>
                            <AvatarImage src={review.reviewer.image || ""} />
                            <AvatarFallback>
                              {reviewerName
                                .split(" ")
                                .map((n) => n[0])
                                .join("")}
                            </AvatarFallback>
                          </Avatar>
                          <div className="min-w-0 flex-1">
                            <div className="flex min-w-0 flex-wrap items-center gap-2">
                              <PersonCell
                                // An unnamed reviewer keeps an id, so staff can tell authors apart.
                                person={{
                                  name: review.reviewer.name,
                                  id: review.reviewer.name?.trim()
                                    ? null
                                    : review.reviewer.profileId,
                                }}
                                anonymousLabel={
                                  review.isAnonymous
                                    ? "Anonymous to the public"
                                    : undefined
                                }
                              />
                              <span className="text-muted-foreground/70">
                                →
                              </span>
                              <p className="min-w-0 break-words text-muted-foreground">
                                {consultantName}
                              </p>
                            </div>
                            <div className="flex items-center gap-1 mt-1">
                              {Array.from({ length: 5 }).map((_, i) => (
                                <Star
                                  key={i}
                                  className={`h-4 w-4 ${
                                    i < review.rating
                                      ? "text-yellow-400 fill-yellow-400"
                                      : "text-muted-foreground/30"
                                  }`}
                                />
                              ))}
                            </div>
                            {review.reviewDescription && (
                              <p className="text-sm text-muted-foreground mt-2 break-words">
                                {review.reviewDescription}
                              </p>
                            )}
                            {review.deletedAt && (
                              <p className="mt-1 text-xs text-destructive">
                                {review.removedBy === "MODERATION"
                                  ? "Removed by moderation"
                                  : "Withdrawn by the author"}
                              </p>
                            )}
                            {review.replyDeletedAt && (
                              <p className="mt-1 text-xs text-destructive">
                                {review.replyRemovedBy === "MODERATION"
                                  ? "Reply removed by moderation"
                                  : "Reply withdrawn by the expert"}
                              </p>
                            )}
                            {latestModerationAction && (
                              <p className="mt-1 text-xs text-muted-foreground">
                                {humaniseActionType(
                                  latestModerationAction.actionType,
                                )}{" "}
                                by {actorName(latestModerationAction.takenBy)} ·{" "}
                                {formatDate(latestModerationAction.createdAt)}
                              </p>
                            )}
                          </div>
                        </div>
                        <span className="shrink-0 whitespace-nowrap text-right text-xs text-muted-foreground/70">
                          {formatDate(review.createdAt)}
                        </span>
                      </div>
                      <div className="flex justify-end gap-2 mt-4">
                        <ConfirmDialog
                          trigger={
                            <Button
                              variant="outline"
                              size="sm"
                              className="gap-1"
                            >
                              <ThumbsDown className="h-4 w-4" />
                              Remove
                            </Button>
                          }
                          title="Remove this review?"
                          description={`${reviewerName}'s review of ${consultantName} is taken off the public profile.`}
                          confirmLabel="Remove review"
                          tone="destructive"
                          requireReason={{ label: "Reason" }}
                          onConfirm={async ({ reason = "" }) => {
                            await deleteReviewMutation.mutateAsync({
                              reviewId: review.id,
                              reason,
                            });
                          }}
                        />
                      </div>
                    </CardContent>
                  </Card>
                );
              })}
            </div>
          )}
          {/* Kept mounted on an empty page, so the queue can always page back. */}
          {reviewsData && reviewsData.pagination.total > 0 && (
            <TablePagination
              page={reviewsData.pagination.page}
              pageSize={reviewsData.pagination.limit}
              total={reviewsData.pagination.total}
              onPageChange={setReviewsPage}
            />
          )}
        </TabsContent>
      </Tabs>

      {/* Report Detail Dialog */}
      <ResponsiveModal
        open={!!selectedReport}
        onOpenChange={() => setSelectedReport(null)}
      >
        <ResponsiveModalContent className="max-w-2xl">
          {selectedReport && (
            <>
              <ResponsiveModalHeader>
                <ResponsiveModalTitle className="flex items-center gap-2">
                  <Flag className="h-5 w-5 text-red-500" />
                  Report {selectedReport.id.slice(0, 8)}...
                </ResponsiveModalTitle>
                <ResponsiveModalDescription>
                  Review and take action on this report
                </ResponsiveModalDescription>
              </ResponsiveModalHeader>
              <div className="space-y-4">
                {selectedReport.contentText ? (
                  <div className="p-4 rounded-lg border bg-muted">
                    <Label className="text-sm font-medium">
                      Reported content
                    </Label>
                    <p className="mt-1 whitespace-pre-wrap break-words text-sm">
                      {selectedReport.contentText}
                    </p>
                    {selectedReport.streamChannelCid && (
                      <p className="mt-2 text-xs text-muted-foreground/70">
                        Channel {selectedReport.streamChannelCid}
                      </p>
                    )}
                  </div>
                ) : (
                  <div className="p-4 rounded-lg border border-dashed">
                    <Label className="text-sm font-medium">
                      Reported content
                    </Label>
                    <p className="mt-1 text-sm text-muted-foreground">
                      The reporter sent no excerpt with this report.
                    </p>
                  </div>
                )}
                {selectedReport.review && (
                  <div className="rounded-lg border p-3 text-sm">
                    <Label className="text-sm font-medium">
                      Reported review
                    </Label>
                    <p className="mt-1 text-muted-foreground">
                      {selectedReport.review.rating} out of 5 stars for{" "}
                      {selectedReport.review.consultantProfile.user.name ??
                        "Unknown expert"}
                    </p>
                    {selectedReport.review.reviewDescription && (
                      <p className="mt-1 whitespace-pre-wrap break-words">
                        {selectedReport.review.reviewDescription}
                      </p>
                    )}
                  </div>
                )}
                {selectedReportDetail?.exclusionDropsBelowGate && (
                  <p
                    role="note"
                    className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-sm"
                  >
                    Excluding this review from the rating would take this expert
                    below the minimum needed to publish a score, so their rating
                    would stop showing.
                  </p>
                )}
                {selectedReport.description && (
                  <div>
                    <Label className="text-sm font-medium">
                      Reporter&apos;s description
                    </Label>
                    <p className="text-sm text-muted-foreground">
                      {selectedReport.description}
                    </p>
                  </div>
                )}
                <div className="grid gap-4 sm:grid-cols-2">
                  <div>
                    <Label className="text-sm font-medium">Reported By</Label>
                    <p className="text-sm text-muted-foreground">
                      {selectedReport.reportedBy?.name || "Anonymous"}
                    </p>
                    <p className="text-xs text-muted-foreground/70">
                      {selectedReport.reportedBy?.email}
                    </p>
                  </div>
                  <div>
                    <Label className="text-sm font-medium">Target User</Label>
                    <p className="text-sm text-muted-foreground">
                      {selectedReport.targetUser.name ||
                        selectedReport.targetUser.email}
                    </p>
                    <p className="text-xs text-muted-foreground/70">
                      {userRoleLabel(selectedReport.targetUser.role)}
                      {describeEnforcementState(selectedReport.targetUser)}
                    </p>
                  </div>
                </div>
                <div>
                  <Label className="text-sm font-medium">Reason</Label>
                  <p className="text-sm text-muted-foreground">
                    {reportReasonLabel(selectedReport.reason)}
                    {selectedReport.reportCount > 1
                      ? ` (${selectedReport.reportCount} reports)`
                      : ""}
                  </p>
                  <p className="mt-1 text-xs text-muted-foreground">
                    A human moderator reviews every report; no automated
                    decision is used. Notice sent to parties states policy
                    ground &ldquo;
                    {reportReasonLabel(selectedReport.reason)}&rdquo; and appeal
                    reference {formatReportReference(selectedReport.id)}.
                  </p>
                </div>
                {selectedReportDetail?.bookingContext && (
                  <div className="rounded-lg border bg-muted/40 p-3 space-y-2">
                    <Label className="text-sm font-medium">
                      Booking context
                    </Label>
                    <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
                      <span>
                        Session:{" "}
                        {humanizeEnum(
                          selectedReportDetail.bookingContext.appointmentStatus,
                        )}
                      </span>
                      <span>
                        Refunds:{" "}
                        {selectedReportDetail.bookingContext.refundCount}
                        {selectedReportDetail.bookingContext.latestRefundStatus
                          ? ` (${humanizeEnum(selectedReportDetail.bookingContext.latestRefundStatus)})`
                          : ""}
                      </span>
                      <span>
                        Open support cases:{" "}
                        {selectedReportDetail.bookingContext.openSupportCount}
                      </span>
                      <span>
                        Dispute:{" "}
                        {selectedReportDetail.bookingContext.hasDispute
                          ? "Recorded"
                          : "None"}
                      </span>
                    </div>
                    {selectedReportDetail.bookingContext.signals.length > 0 && (
                      <ul className="space-y-0.5 text-xs text-muted-foreground">
                        {selectedReportDetail.bookingContext.signals.map(
                          (signal) => (
                            <li key={signal}>• {signal}</li>
                          ),
                        )}
                      </ul>
                    )}
                  </div>
                )}
                <ReportSupportCaseSection
                  linkedCase={
                    selectedReportDetail?.supportCase ??
                    selectedReport.supportCase ??
                    null
                  }
                  basePath={basePath}
                  canOpen={can("tickets.manage")}
                  onOpen={() => setCaseDialogReportId(selectedReport.id)}
                />
                {selectedReport.latestAction && (
                  <EnforcementSummary action={selectedReport.latestAction} />
                )}
                <div>
                  <Label className="text-sm font-medium">Audit trail</Label>
                  <div className="mt-1">
                    <ActionAuditTrail
                      actions={selectedReportDetail?.actions ?? []}
                      status={selectedReportDetailStatus}
                      onRetry={() => void refetchSelectedReportDetail()}
                    />
                  </div>
                </div>
                <div>
                  <Label htmlFor="note">Moderation Note</Label>
                  <Textarea
                    id="note"
                    placeholder="Add a note about your decision..."
                    className="mt-1"
                    value={moderationNote}
                    onChange={(e) => setModerationNote(e.target.value)}
                  />
                </div>
                <div className={canModerateUsers ? "" : "hidden"}>
                  <Label className="text-sm font-medium">
                    Suspension duration (applies to Suspend only)
                  </Label>
                  <div className="mt-1 flex items-center gap-2">
                    {[7, 30, 90].map((days) => (
                      <Button
                        key={days}
                        type="button"
                        size="sm"
                        variant={
                          suspensionDays === days ? "default" : "outline"
                        }
                        onClick={() => setSuspensionDays(days)}
                        disabled={reportActionMutation.isPending}
                      >
                        {days} days
                      </Button>
                    ))}
                    <Input
                      type="number"
                      min={1}
                      max={365}
                      className="w-24"
                      value={
                        Number.isFinite(suspensionDays) ? suspensionDays : ""
                      }
                      onChange={(e) => {
                        // NaN sentinel lets the field be cleared while typing;
                        // the Suspend button disables until a valid number is back
                        if (e.target.value === "") {
                          setSuspensionDays(Number.NaN);
                          return;
                        }
                        // Reject decimals (e.g. "7.5") rather than truncating
                        // them; invalid input falls back to the NaN sentinel so
                        // the Suspend button stays disabled until a valid whole
                        // number in range is entered.
                        const v = Number(e.target.value);
                        setSuspensionDays(
                          Number.isInteger(v)
                            ? Math.min(365, Math.max(1, v))
                            : Number.NaN,
                        );
                      }}
                      disabled={reportActionMutation.isPending}
                      aria-label="Custom suspension days"
                    />
                  </div>
                </div>
              </div>
              <ResponsiveModalFooter className="gap-2">
                <Button
                  variant="outline"
                  onClick={() => setSelectedReport(null)}
                  disabled={busy}
                >
                  Close
                </Button>
                {/* One button per available action, from a list, so adding
                    "Remove content" did not mean a sixth copy of the same
                    twelve lines. */}
                {availableActions(selectedReport).map((action) => {
                  const Icon = action.icon;
                  return (
                    <Button
                      key={action.key}
                      variant={action.variant}
                      className={action.className}
                      onClick={() => handleReportAction(action.key)}
                      disabled={busy || action.disabled}
                    >
                      {/* #1270 review — the CLICKED button only. `isPending`
                          is shared by every generated action, so one running
                          action used to spin all of them and read as though the
                          whole panel were busy. */}
                      {reportActionMutation.isPending &&
                      reportActionMutation.variables?.action === action.key ? (
                        <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                      ) : (
                        <Icon className="h-4 w-4 mr-2" />
                      )}
                      {action.label}
                    </Button>
                  );
                })}
                {canModerateUsers && selectedReport.targetUser.banned && (
                  <Button
                    variant="outline"
                    onClick={() => setConfirmAction("UNBAN")}
                    disabled={busy}
                  >
                    {unbanMutation.isPending ? (
                      <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                    ) : (
                      <ShieldOff className="h-4 w-4 mr-2" />
                    )}
                    Lift ban
                  </Button>
                )}
              </ResponsiveModalFooter>
            </>
          )}
        </ResponsiveModalContent>
      </ResponsiveModal>
      {selectedReport && (
        <OpenReportCaseDialog
          reportId={selectedReport.id}
          basePath={basePath}
          open={caseDialogReportId === selectedReport.id}
          onOpenChange={(open) =>
            setCaseDialogReportId(open ? selectedReport.id : null)
          }
        />
      )}
      {selectedReport && confirmAction && (
        <ConfirmDialog
          open
          onOpenChange={(open) => !open && setConfirmAction(null)}
          title={confirmTitle(
            confirmAction,
            selectedReport.targetUser.name ?? "this account",
            suspensionDays,
          )}
          description={CONFIRM_COPY[confirmAction].description}
          confirmLabel={CONFIRM_COPY[confirmAction].confirmLabel}
          tone={CONFIRM_COPY[confirmAction].tone}
          requireReason={{ label: "Reason (kept on the report)" }}
          onConfirm={async ({ reason = "" }) => {
            if (confirmAction === "UNBAN") {
              await unbanMutation.mutateAsync({
                reportId: selectedReport.id,
                reason,
              });
            } else {
              await reportActionMutation.mutateAsync({
                reportId: selectedReport.id,
                action: confirmAction,
                reason,
              });
            }
            setConfirmAction(null);
          }}
        />
      )}
    </div>
  );
}
