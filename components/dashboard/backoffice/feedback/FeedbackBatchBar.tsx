"use client";

import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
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

/** Ticks the whole page, and marks what is ticked as seen; each one is changed on its own. */
export function FeedbackBatchBar({
  count,
  allPicked,
  busy,
  onPickAll,
  onMarkSeen,
}: Readonly<{
  count: number;
  allPicked: boolean;
  busy: boolean;
  onPickAll: () => void;
  onMarkSeen: () => void;
}>) {
  return (
    <div
      role="toolbar"
      aria-label="Actions on the ticked feedback"
      className="flex flex-wrap items-center gap-3 text-sm"
    >
      <Label className="flex min-h-10 items-center gap-2 font-normal">
        <Checkbox
          checked={allPicked}
          onCheckedChange={onPickAll}
          className="!min-h-4"
        />
        Tick all on this page
      </Label>
      <Button
        variant="outline"
        disabled={busy || count === 0}
        onClick={onMarkSeen}
      >
        {count > 0 ? `Mark ${count} seen` : "Mark seen"}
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
    <div className="flex items-start justify-between gap-2 rounded-xl border border-border bg-card px-4 py-3 text-sm">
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
      <Button variant="ghost" className="min-h-10 shrink-0" onClick={onDismiss}>
        Close
      </Button>
    </div>
  );
}
