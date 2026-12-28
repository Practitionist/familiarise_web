"use client";

import Link from "next/link";
import { useState } from "react";

import { Choice, TextArea, Tick } from "@/components/dashboard/form/fields";
import { Button } from "@/components/ui/button";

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

const COPY: Record<
  Decision,
  { title: string; detail: string; submit: string }
> = {
  APPROVED: {
    title: "Approve",
    detail: "They can publish and take bookings.",
    submit: "Approve",
  },
  NEEDS_INFO: {
    title: "Ask for more",
    detail: "They can send new documents. They stay unverified.",
    submit: "Ask for more",
  },
  REJECTED: {
    title: "Turn down",
    detail: "They can apply again later.",
    submit: "Turn down",
  },
};

/**
 * The decision on one application: pick one, then its checks or its message.
 * The message is what the applicant reads when asked for more or turned down,
 * and the activity log's reason every time.
 */
export function VerificationDecisionForm({
  decisions,
  applicantName,
  documentCount,
  verdicts,
  pending,
  afterDecision,
  skipHref,
  onDecide,
}: Readonly<{
  /** The decisions the application can still take. */
  decisions: readonly Decision[];
  applicantName: string;
  documentCount: number;
  verdicts: DocumentVerdicts;
  pending: boolean;
  /** One line on where the reviewer lands after deciding. */
  afterDecision: string;
  /** The next application, left undecided. */
  skipHref: string;
  onDecide: (decision: Decision, draft: DecisionDraft) => void;
}>) {
  const [chosen, setChosen] = useState<Decision | "">("");
  const [message, setMessage] = useState("");
  const [ticked, setTicked] = useState<ReadonlySet<ChecklistId>>(
    () => new Set(),
  );
  const draft: DecisionDraft = { message, ticked, verdicts, documentCount };
  const markedOther = Object.values(verdicts).includes("OTHER");
  const blocker = chosen ? decisionBlocker(chosen, draft) : null;
  const first = applicantName.split(" ")[0];

  const toggle = (id: ChecklistId, on: boolean) =>
    setTicked((current) => {
      const next = new Set(current);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });

  const messageField = (decision: Decision) => (
    <>
      <TextArea
        label={
          decision === "APPROVED"
            ? "Note for the activity log"
            : `What ${first} will read`
        }
        optional={decision === "APPROVED"}
        hint={
          decision === "APPROVED"
            ? "Needed unless every check is ticked. The applicant does not see it."
            : "Also kept in the activity log."
        }
        value={message}
        onChange={setMessage}
        disabled={pending}
        maxLength={MESSAGE_MAX}
      />
      {decision !== "APPROVED" && (
        <div className="flex flex-wrap gap-1.5">
          {MESSAGE_PRESETS.map((preset) => (
            <Button
              key={preset.label}
              type="button"
              variant="outline"
              className="h-auto min-h-10 whitespace-normal py-1 text-left text-xs"
              onClick={() => setMessage(preset.message)}
              disabled={pending}
            >
              {preset.label}
            </Button>
          ))}
        </div>
      )}
      {markedOther && (
        <p role="note" className="text-[13px]">
          A document is marked Other: name it here and say what is wrong with
          it.
        </p>
      )}
    </>
  );

  return (
    <form
      className="space-y-4 p-4 sm:p-5"
      onSubmit={(event) => {
        event.preventDefault();
        if (chosen && !blocker && !pending) onDecide(chosen, draft);
      }}
    >
      <Choice
        legend="Your decision"
        hideLegend
        value={chosen}
        onChange={setChosen}
        options={decisions.map((decision) => ({
          value: decision,
          title: COPY[decision].title,
          detail: COPY[decision].detail,
          extra: (
            <>
              {decision === "APPROVED" && (
                <div>
                  {CHECKLIST.map((item) => (
                    <Tick
                      key={item.id}
                      label={item.label}
                      checked={ticked.has(item.id)}
                      disabled={pending}
                      onChange={(on) => toggle(item.id, on)}
                    />
                  ))}
                </div>
              )}
              {messageField(decision)}
            </>
          ),
        }))}
      />
      {blocker && (
        <p aria-live="polite" className="text-[13px] text-muted-foreground">
          {blocker}
        </p>
      )}
      <div className="flex flex-wrap items-center justify-end gap-2">
        <p className="min-w-0 flex-1 basis-48 text-[13px] text-muted-foreground">
          {afterDecision}
        </p>
        <Button asChild variant="outline" className="min-h-10">
          <Link href={skipHref}>Skip for now</Link>
        </Button>
        <Button
          type="submit"
          className="min-h-10"
          disabled={!chosen || Boolean(blocker) || pending}
        >
          {chosen ? COPY[chosen].submit : "Choose a decision"}
        </Button>
      </div>
    </form>
  );
}
