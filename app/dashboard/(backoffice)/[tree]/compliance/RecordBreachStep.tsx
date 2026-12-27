"use client";

import { useId, useState } from "react";

import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { fromOperatorWallTime } from "@/lib/time/operator-zone";
import {
  BREACH_NOTICE_CHANNELS,
  BREACH_NOTICE_CHANNEL_LABEL,
  type BreachNoticeChannel,
  type BreachStep,
} from "@/schemas/backoffice/data-breach";

import { postJson } from "./compliance-list";

const STEP_COPY: Record<
  BreachStep,
  { button: string; title: string; reasonLabel: string }
> = {
  "board-notice": {
    button: "Record first notice",
    title: "Record the first notice to the Data Protection Board",
    reasonLabel: "Note for the activity log",
  },
  "board-report": {
    button: "Record detailed report",
    title: "Record the detailed report to the Data Protection Board",
    reasonLabel: "Note for the activity log",
  },
  people: {
    button: "Record notice to people",
    title: "Record the notice to the affected people",
    reasonLabel: "What they were told",
  },
};

/** An IST date and time, to the second. */
export function WallTimeField({
  id,
  label,
  value,
  onChange,
}: Readonly<{
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
}>) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Input
        id={id}
        type="datetime-local"
        step={1}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
    </div>
  );
}

/** Records one of a breach's three duties; each is recorded once. */
export function RecordBreachStep({
  breach,
  step,
  onRecorded,
}: Readonly<{
  breach: { id: string; dpbReference: string | null };
  step: BreachStep;
  onRecorded: () => void;
}>) {
  const [wallTime, setWallTime] = useState("");
  const [reference, setReference] = useState(breach.dpbReference ?? "");
  const [channel, setChannel] = useState<BreachNoticeChannel>("EMAIL");
  const fieldId = useId();
  const copy = STEP_COPY[step];
  return (
    <ConfirmDialog
      trigger={
        <Button variant="outline" className="min-h-10">
          {copy.button}
        </Button>
      }
      title={copy.title}
      description="This is recorded once and cannot be changed afterwards."
      confirmLabel="Record"
      requireReason={{ label: copy.reasonLabel, minLength: 5 }}
      onConfirm={async ({ reason }) => {
        const notifiedAt = fromOperatorWallTime(wallTime);
        if (!notifiedAt) {
          throw new Error("Enter the date and time it was given.");
        }
        const dpbReference = reference.trim();
        if (step === "board-report" && !dpbReference) {
          throw new Error("Enter the Board's acknowledgement reference.");
        }
        const boardDetail = dpbReference ? { dpbReference } : {};
        const detail =
          step === "people" ? { channel, note: reason } : boardDetail;
        await postJson(
          `/api/admin/data-breaches/${breach.id}`,
          { step, notifiedAt: notifiedAt.toISOString(), reason, ...detail },
          "PATCH",
        );
        onRecorded();
      }}
    >
      <div className="space-y-3">
        <WallTimeField
          id={`${fieldId}-at`}
          label="Given at (IST)"
          value={wallTime}
          onChange={setWallTime}
        />
        {step === "people" ? (
          <div className="space-y-1.5">
            <Label htmlFor={`${fieldId}-channel`}>How they were told</Label>
            <Select
              value={channel}
              onValueChange={(value) => {
                const next = BREACH_NOTICE_CHANNELS.find((c) => c === value);
                if (next) setChannel(next);
              }}
            >
              <SelectTrigger id={`${fieldId}-channel`}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {BREACH_NOTICE_CHANNELS.map((c) => (
                  <SelectItem key={c} value={c}>
                    {BREACH_NOTICE_CHANNEL_LABEL[c]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        ) : (
          <div className="space-y-1.5">
            <Label htmlFor={`${fieldId}-ref`}>
              {step === "board-report"
                ? "Board reference"
                : "Board reference, if one was given"}
            </Label>
            <Input
              id={`${fieldId}-ref`}
              value={reference}
              onChange={(e) => setReference(e.target.value)}
              placeholder="The acknowledgement number the Board gave"
            />
          </div>
        )}
      </div>
    </ConfirmDialog>
  );
}
