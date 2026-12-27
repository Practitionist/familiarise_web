"use client";

import { useEffect, useState, type ReactNode } from "react";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  DestructiveNotice,
  TypedConfirmField,
} from "@/components/dashboard/TypedConfirm";

export const MIN_REASON_LENGTH = 5;

/**
 * Every console door asks why before it acts; the reason lands
 * in the OpsActionLog row. Extra fields (an amount, a date) ride as children.
 */
export function ReasonDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel,
  reasonLabel = "Reason (kept in the activity log)",
  pending,
  canConfirm = true,
  onConfirm,
  requireTyped,
  confirmFor,
  warning,
  children,
}: Readonly<{
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: string;
  confirmLabel: string;
  /** The reason field's label, when the action words its own question. */
  reasonLabel?: string;
  pending: boolean;
  canConfirm?: boolean;
  /** The reason, and the word as typed and matched when one is asked; send that word, never a constant. */
  onConfirm: (reason: string, typed?: string) => void;
  /** Confirm stays off until the operator types exactly this. */
  requireTyped?: string;
  /** What the typed word confirms; when it changes, the typed word is cleared. */
  confirmFor?: string;
  /** What the action does and whether it can be undone, shown as a destructive banner. */
  warning?: ReactNode;
  children?: ReactNode;
}>) {
  const [reason, setReason] = useState("");
  const [typed, setTyped] = useState("");
  const [typedFor, setTypedFor] = useState(confirmFor);
  if (typedFor !== confirmFor) {
    setTypedFor(confirmFor);
    setTyped("");
  }
  // A parent closing the dialog (success, Cancel) must not leave this
  // reason or word for the next door.
  useEffect(() => {
    if (!open) {
      setReason("");
      setTyped("");
    }
  }, [open]);
  const ready =
    reason.trim().length >= MIN_REASON_LENGTH &&
    canConfirm &&
    (!requireTyped || typed === requireTyped);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          {warning && <DestructiveNotice>{warning}</DestructiveNotice>}
          {children}
          <div className="space-y-1.5">
            <Label htmlFor="ops-reason">{reasonLabel}</Label>
            <Textarea
              id="ops-reason"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="Why are you doing this?"
            />
          </div>
          {requireTyped && (
            <TypedConfirmField
              word={requireTyped}
              value={typed}
              onChange={setTyped}
              disabled={pending}
            />
          )}
        </div>
        <DialogFooter>
          <Button
            variant="outline"
            onClick={() => onOpenChange(false)}
            disabled={pending}
          >
            Cancel
          </Button>
          <Button
            onClick={() =>
              onConfirm(reason.trim(), requireTyped ? typed : undefined)
            }
            disabled={!ready || pending}
          >
            {pending ? "Working…" : confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
