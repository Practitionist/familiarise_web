"use client";

import { Button } from "@/components/ui/button";
import type { FeedbackBatchResult } from "@/schemas/backoffice/feedback";

/** "3 marked as seen, 1 could not be", and each feedback that was left alone with its reason. */
export function feedbackBatchOutcome(results: readonly FeedbackBatchResult[]): {
  summary: string;
  refused: FeedbackBatchResult[];
} {
  const refused = results.filter((result) => !result.ok);
  const done = results.length - refused.length;
  return {
    summary:
      refused.length > 0
        ? `${done} marked as seen, ${refused.length} could not be`
        : `${done} marked as seen`,
    refused,
  };
}

/** The action on the feedback ticked in the list; each one is changed on its own. */
export function FeedbackBatchBar({
  count,
  busy,
  onMarkSeen,
  onClear,
}: Readonly<{
  count: number;
  busy: boolean;
  onMarkSeen: () => void;
  onClear: () => void;
}>) {
  return (
    <div
      role="toolbar"
      aria-label="Actions on the selected feedback"
      className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-card px-3 py-2 text-sm"
    >
      <span className="font-medium text-foreground">{count} selected</span>
      <Button
        size="sm"
        variant="outline"
        className="h-8"
        disabled={busy}
        onClick={onMarkSeen}
      >
        Mark seen
      </Button>
      <Button
        size="sm"
        variant="ghost"
        className="h-8 text-muted-foreground"
        disabled={busy}
        onClick={onClear}
      >
        Clear selection
      </Button>
    </div>
  );
}

/** What the last batch did: the tally, and each feedback that was left alone with its reason. */
export function FeedbackBatchNotice({
  results,
  onDismiss,
}: Readonly<{
  results: readonly FeedbackBatchResult[];
  onDismiss: () => void;
}>) {
  const { summary, refused } = feedbackBatchOutcome(results);
  return (
    <div className="flex items-start justify-between gap-2 rounded-lg border border-border bg-card px-3 py-2 text-sm">
      {/* The live region holds text only; the button sits outside it. */}
      <output className="block min-w-0 space-y-1">
        <p className="font-medium text-foreground">
          {summary}
          {refused.length > 0 ? ":" : ""}
        </p>
        {refused.length > 0 && (
          <ul className="space-y-1 text-muted-foreground">
            {refused.map((result) => (
              <li key={result.id}>
                <span className="font-medium text-foreground">
                  {result.title ?? "Feedback"}
                </span>
                {`: ${result.error ?? "It could not be changed."}`}
              </li>
            ))}
          </ul>
        )}
      </output>
      <Button
        size="sm"
        variant="ghost"
        className="h-6 shrink-0 px-2 text-xs text-muted-foreground"
        onClick={onDismiss}
      >
        Dismiss
      </Button>
    </div>
  );
}
