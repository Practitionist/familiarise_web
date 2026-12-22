"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useId, useState } from "react";

import {
  AccountActionDialog,
  type AccountAction,
} from "@/components/dashboard/backoffice/AccountActionDialog";
import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { CopyId } from "@/components/dashboard/backoffice/CopyId";
import { PersonCell } from "@/components/dashboard/backoffice/PersonCell";
import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { PageHeader } from "@/components/dashboard/PageScaffold";
import { KeyValueList, Section } from "@/components/dashboard/Section";
import {
  OpenReportCaseDialog,
  ReportCaseLink,
} from "@/components/dashboard/shared/ReportSupportCase";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/hooks/use-toast";
import { fetchWithReauth } from "@/lib/auth/reauth-client";
import {
  moderationReportDetailSchema,
  type ModerationReportDetail,
  type ModerationSideEffects,
  type ReportedReview,
} from "@/lib/backoffice/moderation-schemas";
import { readListBody } from "@/lib/backoffice/money-list-schemas";
import {
  moderationActionBody,
  reviewRemovalBody,
  unbanBody,
} from "@/lib/backoffice/people-door-bodies";
import { moderationReportStatus } from "@/lib/labels/backoffice-labels";
import { userRoleLabel } from "@/lib/labels/personal-dashboard";
import {
  REVIEW_REPORT_REASONS,
  reportReasonLabel,
} from "@/lib/labels/report-reasons";
import { formatReportReference } from "@/lib/moderation/report-reference";
import { REPORTER_RELATION_LABEL } from "@/lib/moderation/review-relation-label";
import { humanizeEnum } from "@/lib/ui/tone";

import {
  ActionHistory,
  EnforcementSummary,
  actorName,
  describeChatGap,
  describeEnforcementState,
  enforcementIncomplete,
  formatDate,
  humaniseActionType,
  isOpenReport,
  readDecisionResult,
  reportTitle,
} from "./report-display";
import { REPORTS_QUERY_KEY, useReportsList } from "./useReportsList";
import { recordCrumbs } from "@/lib/dashboard/backoffice-record-crumbs";

const MIN_REASON_LENGTH = 5;
/** Sent when a report is dismissed with the reason left empty. */
const NO_VIOLATION = "No policy violation found";

/** One tap fills the reason: no violation, then the grounds a report can be filed under. */
const REASON_PRESETS: readonly string[] = [
  NO_VIOLATION,
  ...REVIEW_REPORT_REASONS.filter((r) => r.value !== "OTHER").map(
    (r) => r.label,
  ),
];

type Choice =
  | "DISMISS"
  | "WARN"
  | "REMOVE_CONTENT"
  | "EXCLUDE_REVIEW_AGGREGATE"
  | "ACCOUNT";

const CHOICE_COPY: Record<Choice, { label: string; effect: string }> = {
  DISMISS: {
    label: "Dismiss",
    effect: "The report closes with no action against the account.",
  },
  WARN: {
    label: "Warn",
    effect: "The account gets a warning notice; nothing else changes.",
  },
  REMOVE_CONTENT: {
    label: "Remove content",
    effect: "The message or review is taken down and the author is told.",
  },
  EXCLUDE_REVIEW_AGGREGATE: {
    label: "Exclude from rating",
    effect:
      "The review stays visible but no longer counts in the expert's score.",
  },
  ACCOUNT: {
    label: "Suspend or ban",
    effect: "The account loses access; you choose which, and for how long.",
  },
};

/** What each decision sends to the report's decision route. */
const ACTION_TYPE = {
  DISMISS: "NO_ACTION",
  WARN: "WARNING_ISSUED",
  REMOVE_CONTENT: "CONTENT_REMOVED",
  EXCLUDE_REVIEW_AGGREGATE: "REVIEW_EXCLUDED_FROM_AGGREGATE",
  SUSPEND: "USER_SUSPENDED",
  BAN: "USER_BANNED",
} as const;
type Decision = keyof typeof ACTION_TYPE;

/**
 * The decisions this report can take now, five at most. Removing a review and
 * acting on the account are withheld unless the server says the viewer holds
 * `users.moderate`, rather than offered and refused on submit.
 */
function availableChoices(
  report: ModerationReportDetail,
  canModerateUsers: boolean,
): Choice[] {
  const choices: Choice[] = ["DISMISS", "WARN"];
  const canRemoveContent =
    Boolean(report.streamMessageId) ||
    (report.type === "REVIEW"
      ? Boolean(report.reviewId) && canModerateUsers
      : Boolean(report.reviewId));
  if (canRemoveContent) choices.push("REMOVE_CONTENT");
  if (report.reviewId) choices.push("EXCLUDE_REVIEW_AGGREGATE");
  if (canModerateUsers) choices.push("ACCOUNT");
  return choices;
}

function cancellationsLine(sideEffects: ModerationSideEffects | undefined) {
  const cancelled = sideEffects?.cancellations?.engagementsCancelled;
  const refunded = sideEffects?.cancellations?.refundsIssued;
  return cancelled || refunded
    ? ` ${cancelled ?? 0} appointment(s) cancelled, ${refunded ?? 0} refund(s) issued.`
    : "";
}

function DecisionForm({
  report,
  canModerateUsers,
  nextHref,
}: Readonly<{
  report: ModerationReportDetail;
  canModerateUsers: boolean;
  /** The next open report of the list the operator came from, or that list. */
  nextHref: string;
}>) {
  const router = useRouter();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const reasonId = useId();
  const [choice, setChoice] = useState<Choice | null>(null);
  const [reason, setReason] = useState("");
  // Set while the account dialog is open; holds where a confirmed decision goes next.
  const [accountDialog, setAccountDialog] = useState<{
    next: string | null;
  } | null>(null);

  const choices = availableChoices(report, canModerateUsers);
  const typed = reason.trim();
  const sentReason = typed || (choice === "DISMISS" ? NO_VIOLATION : "");
  const reasonOk = sentReason.length >= MIN_REASON_LENGTH;

  const decide = useMutation({
    mutationFn: async ({
      decision,
      days,
      typed,
    }: {
      decision: Decision;
      days?: number;
      /** The word typed in the account dialog. */
      typed?: string;
      /** Where to go once the decision is saved; null stays on the report. */
      next: string | null;
    }) => {
      // A ban or suspension needs a fresh sign-in; this asks for it and sends the same decision again.
      const response = await fetchWithReauth(
        `/api/staff/moderation/reports/${report.id}/action`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(
            moderationActionBody({
              actionType: ACTION_TYPE[decision],
              reason: sentReason,
              suspensionDays: days,
              confirm: typed,
            }),
          ),
        },
      );
      return readDecisionResult(response, "The decision was not saved.");
    },
    onSuccess: (data, { decision, next }) => {
      void queryClient.invalidateQueries({ queryKey: REPORTS_QUERY_KEY });
      void queryClient.invalidateQueries({
        queryKey: ["staff-moderation-report-detail", report.id],
      });
      void queryClient.invalidateQueries({
        queryKey: ["backoffice-nav-counts"],
      });
      // A half-applied decision stays on screen: the report now shows what did not land.
      if (enforcementIncomplete(data.sideEffects)) {
        toast({
          title: "Decision recorded, enforcement incomplete",
          description: `The decision was saved, but ${describeChatGap(ACTION_TYPE[decision])}. It is retried automatically.`,
          variant: "destructive",
        });
        return;
      }
      toast({
        title: "Decision recorded",
        description: `The report is ${decision === "DISMISS" ? "dismissed" : "resolved"}.${cancellationsLine(data.sideEffects)}`,
      });
      if (next) router.push(next);
    },
  });

  const submit = (andNext: boolean) => {
    if (!choice || !reasonOk || decide.isPending) return;
    const next = andNext ? nextHref : null;
    if (choice === "ACCOUNT") {
      setAccountDialog({ next });
      return;
    }
    decide.mutate(
      { decision: choice, next },
      {
        onError: (error) =>
          toast({
            title: "The decision was not saved",
            description: error.message,
            variant: "destructive",
          }),
      },
    );
  };

  const confirmAccountAction = async (
    action: AccountAction,
    _reason: string,
    typed: string,
  ) => {
    await decide.mutateAsync({
      decision: action.kind,
      days: action.kind === "SUSPEND" ? action.days : undefined,
      typed,
      next: accountDialog?.next ?? null,
    });
  };

  const ready = choice !== null && reasonOk && !decide.isPending;

  return (
    <>
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          submit(true);
        }}
      >
        <RadioGroup
          aria-label="Decision"
          value={choice ?? ""}
          onValueChange={(value) =>
            setChoice(choices.find((c) => c === value) ?? null)
          }
          disabled={decide.isPending}
        >
          {choices.map((option) => (
            <Label key={option} className="flex items-start gap-3 font-normal">
              <RadioGroupItem value={option} className="mt-0.5" />
              <span>
                <span className="block font-medium">
                  {CHOICE_COPY[option].label}
                </span>
                <span className="block text-sm text-muted-foreground">
                  {CHOICE_COPY[option].effect}
                </span>
              </span>
            </Label>
          ))}
        </RadioGroup>

        {choice === "EXCLUDE_REVIEW_AGGREGATE" &&
          report.exclusionDropsBelowGate && (
            <p role="note" className="rounded-lg border bg-muted p-3 text-sm">
              Excluding this review would take this expert below the minimum
              needed to publish a score, so their rating would stop showing.
            </p>
          )}

        <div className="space-y-1.5">
          <Label htmlFor={reasonId}>Reason</Label>
          <Textarea
            id={reasonId}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            disabled={decide.isPending}
            rows={3}
            aria-describedby={`${reasonId}-hint`}
          />
          <div className="flex flex-wrap gap-1.5">
            {REASON_PRESETS.map((preset) => (
              <Button
                key={preset}
                type="button"
                size="sm"
                variant="outline"
                className="h-auto whitespace-normal py-1 text-left text-xs"
                onClick={() => setReason(preset)}
                disabled={decide.isPending}
              >
                {preset}
              </Button>
            ))}
          </div>
          <p id={`${reasonId}-hint`} className="text-xs text-muted-foreground">
            Kept on the report and in the audit log. Optional when dismissing.
          </p>
        </div>

        <div className="flex flex-wrap gap-2">
          <Button type="submit" disabled={!ready}>
            Decide and next
          </Button>
          <Button
            type="button"
            variant="outline"
            disabled={!ready}
            onClick={() => submit(false)}
          >
            Decide
          </Button>
        </div>
      </form>

      {/* Outside the form: a submit inside the dialog must not submit the decision again. */}
      <AccountActionDialog
        open={accountDialog !== null}
        onOpenChange={(open) => !open && setAccountDialog(null)}
        userId={report.targetUser.id}
        accountName={report.targetUser.name ?? "this account"}
        canBan={canModerateUsers}
        reason={sentReason}
        onConfirm={confirmAccountAction}
      />
    </>
  );
}

/** The reported review as staff see it: its author, its state and what was already done to it. */
function ReportedReviewSection({
  review,
  reportId,
  canRemove,
  onRemoved,
}: Readonly<{
  review: ReportedReview;
  /** The report this page shows; the removal carries it so the author is told its ground. */
  reportId: string;
  /** The report is closed and the viewer may take reviews down. */
  canRemove: boolean;
  onRemoved: () => void;
}>) {
  const { toast } = useToast();
  const expertName = review.expertProfile.user.name ?? "Unknown expert";
  const removedByModeration =
    review.deletedAt !== null && review.removedBy === "MODERATION";

  const removeReview = async (reason: string) => {
    const response = await fetch(`/api/staff/moderation/reviews/${review.id}`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(reviewRemovalBody(reason, reportId)),
    });
    await readDecisionResult(response, "The review was not removed.");
    toast({ title: "Review removed" });
    onRemoved();
  };

  return (
    <Section
      variant="card"
      title="Reported review"
      actions={
        canRemove && !removedByModeration ? (
          <ConfirmDialog
            trigger={
              <Button variant="outline" size="sm">
                Remove review
              </Button>
            }
            title="Remove this review?"
            description={`The review of ${expertName} is taken off the public profile.`}
            confirmLabel="Remove review"
            tone="destructive"
            requireReason={{ label: "Reason" }}
            onConfirm={({ reason = "" }) => removeReview(reason)}
          />
        ) : null
      }
    >
      <div className="space-y-3 text-sm">
        <PersonCell
          // Staff see who wrote an anonymous review; the public does not.
          person={{ name: review.learnerProfile.user.name }}
          anonymousLabel={
            review.isAnonymous ? "Anonymous to the public" : undefined
          }
        />
        <p className="text-muted-foreground">
          {review.rating} out of 5 stars for {expertName}, written{" "}
          {formatDate(review.createdAt)}
          {review.editedAt ? `, edited ${formatDate(review.editedAt)}` : ""}
        </p>
        {review.reviewDescription && (
          <p className="whitespace-pre-wrap break-words">
            {review.reviewDescription}
          </p>
        )}
        {review.deletedAt && (
          <p className="text-destructive">
            {removedByModeration
              ? "Removed by moderation"
              : "Withdrawn by the author"}
          </p>
        )}
        {review.replyBody && (
          <p className="whitespace-pre-wrap break-words text-muted-foreground">
            Expert&apos;s reply: {review.replyBody}
          </p>
        )}
        {review.replyDeletedAt && (
          <p className="text-destructive">
            {review.replyRemovedBy === "MODERATION"
              ? "Reply removed by moderation"
              : "Reply withdrawn by the expert"}
          </p>
        )}
        {review.moderationActions.length > 0 && (
          <div>
            <p className="font-medium">Earlier actions on this review</p>
            <ul className="mt-1 space-y-1 text-muted-foreground">
              {review.moderationActions.map((action) => (
                <li key={`${action.actionType}-${action.createdAt}`}>
                  {humaniseActionType(action.actionType)} by{" "}
                  {actorName(action.takenBy)}, {formatDate(action.createdAt)}
                  {action.notes ? `: ${action.notes}` : ""}
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </Section>
  );
}

function BookingContext({
  context,
}: Readonly<{
  context: NonNullable<ModerationReportDetail["bookingContext"]>;
}>) {
  return (
    <Section variant="card" title="Booking context">
      <KeyValueList
        items={[
          { label: "Session", value: humanizeEnum(context.appointmentStatus) },
          {
            label: "Refunds",
            value: `${context.refundCount}${
              context.latestRefundStatus
                ? ` (${humanizeEnum(context.latestRefundStatus)})`
                : ""
            }`,
          },
          {
            label: "Open support cases",
            value: String(context.openSupportCount),
          },
          {
            label: "Dispute",
            value: context.hasDispute ? "Recorded" : "None",
          },
        ]}
      />
      {context.signals.length > 0 && (
        <ul className="mt-3 list-disc space-y-0.5 pl-5 text-sm text-muted-foreground">
          {context.signals.map((signal) => (
            <li key={signal}>{signal}</li>
          ))}
        </ul>
      )}
    </Section>
  );
}

/** The next open row after this one; else any other open row. */
function nextOpenReport<Row extends { id: string; status: string }>(
  rows: readonly Row[],
  reportId: string,
): Row | undefined {
  const at = rows.findIndex((row) => row.id === reportId);
  const after = at >= 0 ? rows.slice(at + 1).find(isOpenReport) : undefined;
  return after ?? rows.find((row) => row.id !== reportId && isOpenReport(row));
}

/** The reported account, the link to its page and, while it is banned, the ban's lift. */
function ReportedAccount({
  report,
  canModerateUsers,
  onChanged,
}: Readonly<{
  report: ModerationReportDetail;
  canModerateUsers: boolean;
  onChanged: () => void;
}>) {
  const { can, basePath } = useBackofficeCapability();
  const { toast } = useToast();
  const targetName = report.targetUser.name ?? "this account";

  const liftBan = async (reason: string) => {
    const response = await fetch(
      `/api/staff/moderation/reports/${report.id}/unban`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(unbanBody({ reason })),
      },
    );
    const data = await readDecisionResult(response, "The ban was not lifted.");
    if (enforcementIncomplete(data.sideEffects)) {
      toast({
        title: "Ban lifted, chat not restored",
        description: `The account can sign in again, but ${describeChatGap("USER_REINSTATED")}. It is retried automatically.`,
        variant: "destructive",
      });
    } else {
      toast({
        title: "Ban lifted",
        description: "The account is reinstated and can use chat again.",
      });
    }
    onChanged();
  };

  return (
    <div className="flex flex-wrap items-start justify-between gap-2">
      <PersonCell person={report.targetUser} />
      <span className="flex flex-wrap items-center gap-2">
        {can("users.read") && (
          <Button variant="outline" size="sm" asChild>
            <Link
              href={`${basePath}/users/${encodeURIComponent(report.targetUser.id)}`}
            >
              Open account
            </Link>
          </Button>
        )}
        {canModerateUsers && report.targetUser.banned && (
          <ConfirmDialog
            trigger={
              <Button variant="outline" size="sm">
                Lift ban
              </Button>
            }
            title={`Lift the ban on ${targetName}?`}
            description="The account can sign in again and its chat access is restored."
            confirmLabel="Lift ban"
            requireReason={{ label: "Reason" }}
            onConfirm={({ reason = "" }) => liftBan(reason)}
          />
        )}
      </span>
    </div>
  );
}

/** The report's support case, or the button that opens one. */
function SupportCaseSection({
  supportCase,
  basePath,
  onOpenCase,
}: Readonly<{
  supportCase: ModerationReportDetail["supportCase"];
  basePath: string;
  onOpenCase: () => void;
}>) {
  return (
    <Section
      variant="card"
      title="Support case"
      actions={
        supportCase ? (
          <ReportCaseLink basePath={basePath} supportCase={supportCase} />
        ) : (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={onOpenCase}
          >
            Open support case
          </Button>
        )
      }
    >
      <p className="text-sm text-muted-foreground">
        {supportCase
          ? "Chat access, if needed, is requested on this case."
          : "No case yet. Open one to work this report with the reporter."}
      </p>
    </Section>
  );
}

/** A closed report's decision card: when it was resolved, what was enforced, and the way on. */
function ResolvedDecision({
  report,
  nextHref,
  hasNext,
}: Readonly<{
  report: ModerationReportDetail;
  nextHref: string;
  /** `nextHref` is another open report, not the list. */
  hasNext: boolean;
}>) {
  const latestAction = report.actions.at(-1);
  return (
    <div className="space-y-3">
      <p className="text-sm text-muted-foreground">
        This report is resolved
        {report.resolvedAt ? `, ${formatDate(report.resolvedAt)}` : ""}.
      </p>
      {latestAction && <EnforcementSummary action={latestAction} />}
      <Button variant="outline" size="sm" asChild>
        <Link href={nextHref}>
          {hasNext ? "Next open report" : "Back to reports"}
        </Link>
      </Button>
    </div>
  );
}

/**
 * One report at its own URL: the reported content and its context on the left,
 * the decision on the right. A decision can move straight on to the next open
 * report of the list the operator came from.
 */
export function ReportDecision({ reportId }: Readonly<{ reportId: string }>) {
  const { can, basePath } = useBackofficeCapability();
  const queryClient = useQueryClient();
  const list = useReportsList();
  const [caseDialogOpen, setCaseDialogOpen] = useState(false);

  const detailKey = ["staff-moderation-report-detail", reportId];
  const detail = useQuery({
    queryKey: detailKey,
    queryFn: async () => {
      const response = await fetch(
        `/api/staff/moderation/reports/${encodeURIComponent(reportId)}`,
      );
      return readListBody(
        response,
        moderationReportDetailSchema,
        "Failed to fetch the report",
      );
    },
  });

  if (!detail.data) {
    if (detail.isError) {
      return (
        <ErrorState
          title="The report could not be loaded"
          onRetry={() => void detail.refetch()}
        />
      );
    }
    return (
      <output aria-busy="true" className="block space-y-4">
        <span className="sr-only">Loading…</span>
        <Skeleton className="h-10 w-64" />
        <Skeleton className="h-64 rounded-xl" />
      </output>
    );
  }

  const report = detail.data.report;
  const canModerateUsers =
    can("users.moderate") && detail.data.capabilities.canModerateUsers;
  const open = isOpenReport(report);
  const title = reportTitle(report);
  const targetState = describeEnforcementState(report.targetUser);

  // The next open row after this one; else any other open row; else the list.
  const nextRow = nextOpenReport(list.rows, reportId);
  const nextHref = nextRow ? list.reportHref(nextRow.id) : list.listHref;

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: detailKey });
    void queryClient.invalidateQueries({ queryKey: REPORTS_QUERY_KEY });
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title={title.primary}
        breadcrumbs={recordCrumbs(
          "report",
          basePath,
          formatReportReference(report.id),
          list.listHref,
        )}
        meta={
          <span className="flex flex-wrap items-center gap-2">
            <StatusBadge {...moderationReportStatus(report.status)} />
            <StatusBadge label={humanizeEnum(report.type)} tone="neutral" />
            <span className="text-sm text-muted-foreground">
              {formatReportReference(report.id)}
            </span>
            <CopyId value={report.id} label="Report ID" />
          </span>
        }
      />

      <div className="grid gap-6 lg:grid-cols-3">
        <div className="min-w-0 space-y-6 lg:col-span-2">
          <Section variant="card" title="Reported content">
            {report.contentText ? (
              <p className="whitespace-pre-wrap break-words text-sm">
                {report.contentText}
              </p>
            ) : (
              <p className="text-sm text-muted-foreground">
                The reporter sent no excerpt with this report.
              </p>
            )}
            {report.streamChannelCid && (
              <p className="mt-2 break-all text-xs text-muted-foreground">
                Channel {report.streamChannelCid}
              </p>
            )}
          </Section>

          {report.review && (
            <ReportedReviewSection
              review={report.review}
              reportId={report.id}
              canRemove={canModerateUsers && !open}
              onRemoved={refresh}
            />
          )}

          <Section variant="card" title="Report">
            <KeyValueList
              items={[
                {
                  label: "Reason",
                  value: reportReasonLabel(report.reason),
                  hint:
                    report.reportCount > 1
                      ? `${report.reportCount} reports`
                      : undefined,
                },
                ...(report.description
                  ? [
                      {
                        label: "Reporter's description",
                        value: (
                          <span className="whitespace-pre-wrap">
                            {report.description}
                          </span>
                        ),
                      },
                    ]
                  : []),
                {
                  label: "Reported by",
                  value: <PersonCell person={report.reportedBy} />,
                  hint: [
                    userRoleLabel(report.reportedBy.role),
                    report.reporterRelation &&
                      REPORTER_RELATION_LABEL[report.reporterRelation],
                  ]
                    .filter(Boolean)
                    .join(", "),
                },
                {
                  label: "Reported account",
                  value: (
                    <ReportedAccount
                      report={report}
                      canModerateUsers={canModerateUsers}
                      onChanged={refresh}
                    />
                  ),
                  hint: [userRoleLabel(report.targetUser.role), targetState]
                    .filter(Boolean)
                    .join(", "),
                },
                {
                  label: "Reported",
                  value: formatDate(report.createdAt),
                },
              ]}
            />
          </Section>

          {report.bookingContext && (
            <BookingContext context={report.bookingContext} />
          )}

          {(report.supportCase || can("tickets.manage")) && (
            <SupportCaseSection
              supportCase={report.supportCase}
              basePath={basePath}
              onOpenCase={() => setCaseDialogOpen(true)}
            />
          )}

          <Section variant="card" title="History">
            <ActionHistory actions={report.actions} />
          </Section>
        </div>

        <div className="min-w-0 lg:sticky lg:top-4 lg:self-start">
          <Section variant="card" title="Decision">
            {open ? (
              <DecisionForm
                // A fresh form per report: the last report's choice and reason never carry over.
                key={report.id}
                report={report}
                canModerateUsers={canModerateUsers}
                nextHref={nextHref}
              />
            ) : (
              <ResolvedDecision
                report={report}
                nextHref={nextHref}
                hasNext={nextRow !== undefined}
              />
            )}
          </Section>
        </div>
      </div>

      <OpenReportCaseDialog
        reportId={report.id}
        basePath={basePath}
        open={caseDialogOpen}
        onOpenChange={setCaseDialogOpen}
      />
    </div>
  );
}
