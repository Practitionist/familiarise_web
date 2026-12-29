"use client";

import { useState } from "react";

import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { ticketPriority } from "@/lib/labels/backoffice-labels";
import type {
  InboxBatchAction,
  InboxBatchResult,
  InboxOperator,
} from "@/schemas/backoffice/support-inbox";

const UNASSIGNED = "unassigned";
const PRIORITIES = ["URGENT", "HIGH", "MEDIUM", "LOW"] as const;

const DONE_WORD: Record<InboxBatchAction["type"], string> = {
  assign: "assigned",
  priority: "updated",
  close: "closed",
};

/** "3 assigned, 1 could not be", and each case that was refused with its reason. */
export function batchOutcome(
  action: InboxBatchAction,
  results: readonly InboxBatchResult[],
): { summary: string; refused: InboxBatchResult[] } {
  const refused = results.filter((result) => !result.ok);
  const done = results.length - refused.length;
  const word =
    action.type === "assign" && action.assignedToId === null
      ? "unassigned"
      : DONE_WORD[action.type];
  return {
    summary:
      refused.length > 0
        ? `${done} ${word}, ${refused.length} could not be`
        : `${done} ${word}`,
    refused,
  };
}

/** The actions on the cases ticked in the inbox; each case is changed and audited on its own. */
export function InboxBatchBar({
  count,
  busy,
  viewerId,
  operators,
  onAction,
  onClear,
}: Readonly<{
  count: number;
  busy: boolean;
  viewerId: string;
  operators: readonly InboxOperator[];
  onAction: (action: InboxBatchAction) => Promise<void>;
  onClear: () => void;
}>) {
  const [closing, setClosing] = useState(false);
  // A failed request is shown by the list; only the close dialog needs the rejection.
  const fire = (action: InboxBatchAction) => {
    onAction(action).catch(() => undefined);
  };
  const cases = count === 1 ? "1 case" : `${count} cases`;
  return (
    <div
      role="toolbar"
      aria-label="Actions on the selected cases"
      className="flex flex-wrap items-center gap-2 border-b border-border bg-muted/50 px-4 py-2 text-sm sm:px-5"
    >
      <span className="font-medium text-foreground">{count} chosen</span>
      <Button
        variant="outline"
        className="min-h-10"
        disabled={busy}
        onClick={() => fire({ type: "assign", assignedToId: viewerId })}
      >
        Take them
      </Button>
      <Select
        value=""
        disabled={busy}
        onValueChange={(id) =>
          fire({
            type: "assign",
            assignedToId: id === UNASSIGNED ? null : id,
          })
        }
      >
        <SelectTrigger className="h-10 w-auto text-sm" aria-label="Give to">
          <SelectValue placeholder="Give to…" />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={UNASSIGNED}>Unassigned</SelectItem>
          {operators.map((operator) => (
            <SelectItem key={operator.id} value={operator.id}>
              {operator.id === viewerId ? "You" : (operator.name ?? "Operator")}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <Select
        value=""
        disabled={busy}
        onValueChange={(value) => {
          const priority = PRIORITIES.find((p) => p === value);
          if (priority) fire({ type: "priority", priority });
        }}
      >
        <SelectTrigger className="h-10 w-auto text-sm" aria-label="Priority">
          <SelectValue placeholder="Priority" />
        </SelectTrigger>
        <SelectContent>
          {PRIORITIES.map((priority) => (
            <SelectItem key={priority} value={priority}>
              {ticketPriority(priority).label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <Button
        variant="outline"
        className="min-h-10"
        disabled={busy}
        onClick={() => setClosing(true)}
      >
        Close
      </Button>
      <Button
        variant="ghost"
        className="min-h-10 text-muted-foreground"
        disabled={busy}
        onClick={onClear}
      >
        Clear choice
      </Button>
      <ConfirmDialog
        open={closing}
        onOpenChange={setClosing}
        title={`Close ${cases}?`}
        description="Customers can't reply on a closed case. The reason is saved on each case as a private note."
        confirmLabel={`Close ${cases}`}
        requireReason={{ label: "Reason" }}
        onConfirm={({ reason }) =>
          onAction({ type: "close", reason: reason ?? "" })
        }
      />
    </div>
  );
}
