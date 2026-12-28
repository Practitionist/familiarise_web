"use client";

import { useEffect, useId, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";

/** A one-off action that asks for its own reason inline before it runs. */
export function ReasonAction({
  label,
  confirmLabel,
  busy,
  minLength = 1,
  defaultOpen = false,
  onConfirm,
}: Readonly<{
  label: string;
  confirmLabel: string;
  busy: boolean;
  minLength?: number;
  /** Shows the reason field at once, for a dialog opened to take this action. */
  defaultOpen?: boolean;
  onConfirm: (reason: string, done: () => void) => void;
}>) {
  const id = useId();
  const [open, setOpen] = useState(defaultOpen);
  const [reason, setReason] = useState("");
  const field = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (open) field.current?.focus();
  }, [open]);
  if (!open)
    return (
      <Button
        size="sm"
        variant="outline"
        disabled={busy}
        onClick={() => setOpen(true)}
      >
        {label}
      </Button>
    );
  return (
    <form
      className="space-y-2"
      onSubmit={(event) => {
        event.preventDefault();
        onConfirm(reason.trim(), () => {
          setOpen(false);
          setReason("");
        });
      }}
    >
      <div className="space-y-1.5">
        <Label htmlFor={id}>Reason</Label>
        <Textarea
          id={id}
          ref={field}
          aria-label={`Reason: ${label}`}
          aria-describedby={`${id}-hint`}
          value={reason}
          onChange={(event) => setReason(event.target.value)}
          required
        />
        <p id={`${id}-hint`} className="text-[13px] text-muted-foreground">
          Kept in the case&apos;s private history.
          {minLength > 1 && ` At least ${minLength} characters.`}
        </p>
      </div>
      <div className="flex gap-2">
        <Button size="sm" disabled={busy || reason.trim().length < minLength}>
          {confirmLabel}
        </Button>
        <Button
          size="sm"
          type="button"
          variant="ghost"
          onClick={() => setOpen(false)}
        >
          Cancel
        </Button>
      </div>
    </form>
  );
}
