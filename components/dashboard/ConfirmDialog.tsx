"use client";

import { Loader2 } from "lucide-react";
import { useId, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import {
  ResponsiveModal,
  ResponsiveModalContent,
  ResponsiveModalDescription,
  ResponsiveModalFooter,
  ResponsiveModalHeader,
  ResponsiveModalTitle,
  ResponsiveModalTrigger,
} from "@/components/ui/responsive-modal";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/utils/tailwind";
import { DestructiveNotice, TypedConfirmField } from "./TypedConfirm";

export interface ConfirmDialogProps {
  /** Controlled mode; omit both and pass `trigger` for uncontrolled. */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  trigger?: ReactNode;
  title: ReactNode;
  description?: ReactNode;
  /** Extra body under the description, e.g. a summary of what changes. */
  children?: ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  /** Room for a dialog that also shows facts or asks for more than a reason. */
  wide?: boolean;
  /** False keeps confirm off until what `children` asks for is complete. */
  canConfirm?: boolean;
  tone?: "default" | "destructive";
  /** Ask for a written reason; confirm stays disabled below `minLength`. */
  requireReason?: { label?: string; minLength?: number; placeholder?: string };
  /** Confirm stays disabled until the user types exactly this. */
  requireTyped?: string;
  /** What the typed word confirms (a target and amount); when it changes, the typed word is cleared. */
  confirmFor?: string;
  /** What the action does and whether it can be undone, shown as a destructive banner. */
  warning?: ReactNode;
  /**
   * Throw to keep the dialog open with the error shown inline. The message of
   * a thrown `Error` is shown as-is, so write it for the user.
   */
  onConfirm: (ctx: {
    reason?: string;
    /** The word as typed and matched; send this, never a constant. */
    typed?: string;
  }) => Promise<void> | void;
}

const GENERIC_FAILURE = "That didn't go through. Please try again.";

/**
 * The one confirmation for destructive and money actions (#1527 Q10): a
 * centred dialog at sm+ and a bottom sheet on mobile, an optional reason
 * (absorbs the admin ReasonDialog, which asked for five characters), an
 * optional typed confirmation, a pending state, and failures shown inside the
 * dialog rather than in a toast that can be missed.
 */
export function ConfirmDialog({
  open: openProp,
  onOpenChange,
  trigger,
  title,
  description,
  children,
  confirmLabel = "Confirm",
  cancelLabel = "Cancel",
  wide = false,
  canConfirm = true,
  tone = "default",
  requireReason,
  requireTyped,
  confirmFor,
  warning,
  onConfirm,
}: Readonly<ConfirmDialogProps>) {
  const [openState, setOpenState] = useState(false);
  const [reason, setReason] = useState("");
  const [typed, setTyped] = useState("");
  // A word typed for one target never carries over to another.
  const [typedFor, setTypedFor] = useState(confirmFor);
  if (typedFor !== confirmFor) {
    setTypedFor(confirmFor);
    setTyped("");
  }
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const reasonId = useId();
  const errorId = useId();

  const open = openProp ?? openState;
  // However the dialog closes, it opens again with no reason, word or error left over.
  const [wasOpen, setWasOpen] = useState(open);
  if (wasOpen !== open) {
    setWasOpen(open);
    if (!open) {
      setReason("");
      setTyped("");
      setError(null);
    }
  }
  const setOpen = (next: boolean) => {
    // A request in flight cannot be abandoned by closing the dialog.
    if (pending) return;
    if (!next) {
      setReason("");
      setTyped("");
      setError(null);
    }
    if (openProp === undefined) setOpenState(next);
    onOpenChange?.(next);
  };

  const minLength = requireReason?.minLength ?? 5;
  const reasonOk = !requireReason || reason.trim().length >= minLength;
  const typedOk = !requireTyped || typed === requireTyped;

  const confirm = async () => {
    setPending(true);
    setError(null);
    try {
      await onConfirm({
        reason: requireReason ? reason.trim() : undefined,
        typed: requireTyped ? typed : undefined,
      });
      setPending(false);
      setReason("");
      setTyped("");
      if (openProp === undefined) setOpenState(false);
      onOpenChange?.(false);
    } catch (error_) {
      setPending(false);
      setError(
        error_ instanceof Error && error_.message
          ? error_.message
          : GENERIC_FAILURE,
      );
    }
  };

  return (
    <ResponsiveModal open={open} onOpenChange={setOpen}>
      {trigger && (
        <ResponsiveModalTrigger asChild>{trigger}</ResponsiveModalTrigger>
      )}
      <ResponsiveModalContent
        className={cn(
          "max-h-[calc(100dvh-1.5rem)] overflow-y-auto",
          wide ? "sm:max-w-2xl" : "sm:max-w-md",
        )}
      >
        <form
          className="min-w-0 space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            // React events leave a portal through its parents: a form around the trigger must not submit.
            e.stopPropagation();
            if (canConfirm && reasonOk && typedOk && !pending) void confirm();
          }}
        >
          <ResponsiveModalHeader className="text-left">
            <ResponsiveModalTitle>{title}</ResponsiveModalTitle>
            {description && (
              <ResponsiveModalDescription>
                {description}
              </ResponsiveModalDescription>
            )}
          </ResponsiveModalHeader>

          {warning && <DestructiveNotice>{warning}</DestructiveNotice>}

          {children}

          {requireReason && (
            <div className="space-y-1.5">
              <Label htmlFor={reasonId}>
                {requireReason.label ?? "Reason"}
              </Label>
              <Textarea
                id={reasonId}
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                placeholder={requireReason.placeholder}
                disabled={pending}
                rows={3}
                aria-describedby={`${reasonId}-hint`}
              />
              <p
                id={`${reasonId}-hint`}
                className="text-xs text-muted-foreground"
              >
                At least {minLength} characters. This is kept in the activity
                log.
              </p>
            </div>
          )}

          {requireTyped && (
            <TypedConfirmField
              word={requireTyped}
              value={typed}
              onChange={setTyped}
              disabled={pending}
            />
          )}

          {error && (
            <p id={errorId} role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}

          <ResponsiveModalFooter className="gap-2 sm:gap-0">
            <Button
              type="button"
              variant="outline"
              className="min-h-10"
              onClick={() => setOpen(false)}
              disabled={pending}
            >
              {cancelLabel}
            </Button>
            <Button
              type="submit"
              className="min-h-10"
              variant={tone === "destructive" ? "destructive" : "default"}
              disabled={pending || !canConfirm || !reasonOk || !typedOk}
              aria-describedby={error ? errorId : undefined}
            >
              {pending && (
                <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden />
              )}
              {confirmLabel}
            </Button>
          </ResponsiveModalFooter>
        </form>
      </ResponsiveModalContent>
    </ResponsiveModal>
  );
}
