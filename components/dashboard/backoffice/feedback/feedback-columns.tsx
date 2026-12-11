"use client";

import Link from "next/link";
import type { PlatformFeedbackStatus } from "@prisma/client";

import { PersonCell } from "@/components/dashboard/backoffice/PersonCell";
import { Button } from "@/components/ui/button";
import type { ResponsiveColumn } from "@/components/ui/responsive-table";
import {
  feedbackStateOf,
  type FeedbackState,
} from "@/lib/backoffice/feedback-states";
import type { PlatformFeedback } from "@/lib/backoffice/people-list-schemas";
import { OperatorTime } from "@/lib/time/operator-time";
import { humanizeEnum } from "@/lib/ui/tone";

export type FeedbackAction = "seen" | "done" | "reopen";

/** What each action writes, its button, and what the operator is told once it lands. */
export const FEEDBACK_ACTIONS: Record<
  FeedbackAction,
  { status: PlatformFeedbackStatus; label: string; done: string }
> = {
  seen: { status: "ACKNOWLEDGED", label: "Mark seen", done: "Marked as seen" },
  done: { status: "RESOLVED", label: "Mark done", done: "Marked as done" },
  reopen: { status: "PENDING", label: "Reopen", done: "Reopened" },
};

/** The actions a feedback takes in each display state, the first being the one shown on the row. */
const ACTIONS_IN_STATE: Record<FeedbackState, readonly FeedbackAction[]> = {
  new: ["seen", "done"],
  seen: ["done"],
  done: ["reopen"],
};

/** A category as stored, or in words when it is a code such as SUPPORT_FLOW. */
export function feedbackCategoryLabel(category: string): string {
  return /^[A-Z0-9_]+$/.test(category) ? humanizeEnum(category) : category;
}

export interface FeedbackColumnsInput {
  /** The tree's base path, for the link to the author's account. */
  basePath: string;
  canOpenUsers: boolean;
  canOpenCase: boolean;
  expandedIds: ReadonlySet<string>;
  busy: boolean;
  onToggleExpand: (id: string) => void;
  onAction: (feedback: PlatformFeedback, action: FeedbackAction) => void;
  onOpenCase: (feedback: PlatformFeedback) => void;
}

function AuthorCell({
  feedback,
  basePath,
  canOpenUsers,
}: Readonly<{
  feedback: PlatformFeedback;
  basePath: string;
  canOpenUsers: boolean;
}>) {
  const person = { name: feedback.user.name, email: feedback.user.email };
  if (!canOpenUsers) return <PersonCell person={person} />;
  return (
    <Link
      href={`${basePath}/users/${encodeURIComponent(feedback.user.id)}`}
      className="block rounded-sm hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <PersonCell person={person} />
    </Link>
  );
}

/** The title, and under it once opened: the full text and the actions the row itself does not show. */
function TitleCell({
  feedback,
  input,
}: Readonly<{ feedback: PlatformFeedback; input: FeedbackColumnsInput }>) {
  const expanded = input.expandedIds.has(feedback.id);
  const panelId = `feedback-text-${feedback.id}`;
  return (
    <div className="min-w-0 max-w-xl space-y-2">
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={panelId}
        onClick={() => input.onToggleExpand(feedback.id)}
        className="rounded-sm text-left font-medium text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {feedback.title}
      </button>
      {expanded && (
        <div id={panelId} className="space-y-3 font-normal">
          <p className="whitespace-pre-wrap break-words text-sm text-foreground">
            {feedback.description}
          </p>
          <div className="flex flex-wrap gap-2">
            {/* The first action is the row's own button. */}
            {ACTIONS_IN_STATE[feedbackStateOf(feedback.status)]
              .slice(1)
              .map((action) => (
                <Button
                  key={action}
                  size="sm"
                  variant="outline"
                  disabled={input.busy}
                  onClick={() => input.onAction(feedback, action)}
                >
                  {FEEDBACK_ACTIONS[action].label}
                </Button>
              ))}
            {input.canOpenCase && (
              <Button
                size="sm"
                variant="outline"
                onClick={() => input.onOpenCase(feedback)}
              >
                Open as support case
              </Button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/** The feedback table: when, who, category, rating, then the title that opens the full text in place. */
export function feedbackColumns(
  input: FeedbackColumnsInput,
): ResponsiveColumn<PlatformFeedback>[] {
  return [
    {
      key: "createdAt",
      header: "Submitted",
      sortable: true,
      className: "whitespace-nowrap text-sm text-muted-foreground",
      cell: (feedback) => <OperatorTime value={feedback.createdAt} />,
    },
    {
      key: "who",
      header: "Who",
      cell: (feedback) => (
        <AuthorCell
          feedback={feedback}
          basePath={input.basePath}
          canOpenUsers={input.canOpenUsers}
        />
      ),
    },
    {
      key: "category",
      header: "Category",
      cell: (feedback) =>
        feedback.category ? feedbackCategoryLabel(feedback.category) : "—",
    },
    {
      key: "rating",
      header: "Rating",
      className: "tabular-nums",
      cell: (feedback) =>
        feedback.rating === null ? (
          "—"
        ) : (
          <span aria-label={`${feedback.rating} out of 5`}>
            {feedback.rating}/5
          </span>
        ),
    },
    {
      key: "title",
      header: "Title",
      primary: true,
      cell: (feedback) => <TitleCell feedback={feedback} input={input} />,
    },
  ];
}

/** The one action shown on the row itself: the next step for the feedback's state. */
export function FeedbackRowAction({
  feedback,
  busy,
  onAction,
}: Readonly<{
  feedback: PlatformFeedback;
  busy: boolean;
  onAction: (feedback: PlatformFeedback, action: FeedbackAction) => void;
}>) {
  const [action] = ACTIONS_IN_STATE[feedbackStateOf(feedback.status)];
  return (
    <Button
      size="sm"
      variant="ghost"
      className="whitespace-nowrap"
      disabled={busy}
      onClick={() => onAction(feedback, action)}
    >
      {FEEDBACK_ACTIONS[action].label}
    </Button>
  );
}
