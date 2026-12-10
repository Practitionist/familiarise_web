"use client";

import { useId, useState } from "react";

import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";

import {
  CHECKLIST,
  MESSAGE_MAX,
  MESSAGE_PRESETS,
  decisionBlocker,
  type ChecklistId,
  type Decision,
  type DecisionDraft,
  type DocumentVerdicts,
} from "./verification-decision";

const DECISION_BUTTONS: readonly {
  decision: Decision;
  label: string;
  variant: "default" | "outline" | "destructive";
}[] = [
  { decision: "APPROVED", label: "Approve", variant: "default" },
  { decision: "NEEDS_INFO", label: "Ask for more", variant: "outline" },
  { decision: "REJECTED", label: "Reject", variant: "destructive" },
];

function Checklist({
  ticked,
  disabled,
  onToggle,
}: Readonly<{
  ticked: ReadonlySet<ChecklistId>;
  disabled: boolean;
  onToggle: (id: ChecklistId) => void;
}>) {
  return (
    <fieldset className="space-y-2">
      <legend className="mb-2 text-sm font-medium text-foreground">
        Checks
      </legend>
      {CHECKLIST.map((item) => (
        <Label
          key={item.id}
          className="flex items-start gap-2 font-normal text-foreground"
        >
          <Checkbox
            className="mt-0.5"
            checked={ticked.has(item.id)}
            disabled={disabled}
            onCheckedChange={() => onToggle(item.id)}
          />
          {item.label}
        </Label>
      ))}
    </fieldset>
  );
}

/**
 * The decision on one application: the checks, one message and three
 * decisions. The message is what the applicant reads when asked for more or
 * rejected, and the audit log's reason every time.
 */
export function VerificationDecisionForm({
  decisions,
  documentCount,
  verdicts,
  pending,
  afterDecision,
  onDecide,
}: Readonly<{
  /** The decisions the application can still take. */
  decisions: readonly Decision[];
  documentCount: number;
  verdicts: DocumentVerdicts;
  pending: boolean;
  /** One line on where the reviewer lands after deciding. */
  afterDecision: string;
  onDecide: (decision: Decision, draft: DecisionDraft) => void;
}>) {
  const messageId = useId();
  const [message, setMessage] = useState("");
  const [ticked, setTicked] = useState<ReadonlySet<ChecklistId>>(
    () => new Set(),
  );
  const draft: DecisionDraft = { message, ticked, verdicts, documentCount };
  const markedOther = Object.values(verdicts).includes("OTHER");

  const toggle = (id: ChecklistId) =>
    setTicked((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  return (
    <div className="space-y-4">
      <Checklist ticked={ticked} disabled={pending} onToggle={toggle} />

      <div className="space-y-1.5">
        <Label htmlFor={messageId}>Message to the applicant</Label>
        <Textarea
          id={messageId}
          value={message}
          onChange={(event) => setMessage(event.target.value)}
          disabled={pending}
          rows={4}
          maxLength={MESSAGE_MAX}
          aria-describedby={`${messageId}-hint`}
        />
        <div className="flex flex-wrap gap-1.5">
          {MESSAGE_PRESETS.map((preset) => (
            <Button
              key={preset.label}
              type="button"
              size="sm"
              variant="outline"
              className="h-auto whitespace-normal py-1 text-left text-xs"
              onClick={() => setMessage(preset.message)}
              disabled={pending}
            >
              {preset.label}
            </Button>
          ))}
        </div>
        <p id={`${messageId}-hint`} className="text-xs text-muted-foreground">
          The applicant reads this when you ask for more or reject, so both need
          it. On approval it is kept in the audit log only, and you can leave it
          empty once every check is ticked.
        </p>
        {markedOther && (
          <p role="note" className="text-xs text-foreground">
            A document is marked Other: name it in the message and say what is
            wrong with it.
          </p>
        )}
      </div>

      <div className="flex flex-wrap gap-2">
        {DECISION_BUTTONS.filter((button) =>
          decisions.includes(button.decision),
        ).map((button) => {
          const blocker = decisionBlocker(button.decision, draft);
          return (
            <Button
              key={button.decision}
              type="button"
              variant={button.variant}
              disabled={pending || blocker !== null}
              title={blocker ?? undefined}
              onClick={() => onDecide(button.decision, draft)}
            >
              {button.label}
            </Button>
          );
        })}
      </div>
      <p className="text-xs text-muted-foreground">{afterDecision}</p>
    </div>
  );
}
