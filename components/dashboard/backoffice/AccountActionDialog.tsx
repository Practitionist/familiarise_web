"use client";

import { Loader2 } from "lucide-react";
import { useId, useState } from "react";

import { CancelImpactNotice } from "@/components/dashboard/backoffice/door-impact";
import { TypedConfirmField } from "@/components/dashboard/TypedConfirm";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import {
  ResponsiveModal,
  ResponsiveModalContent,
  ResponsiveModalDescription,
  ResponsiveModalFooter,
  ResponsiveModalHeader,
  ResponsiveModalTitle,
} from "@/components/ui/responsive-modal";
import { Textarea } from "@/components/ui/textarea";
import { TYPED_CONFIRM_WORDS } from "@/lib/ui/typed-confirm";

/** A suspension lapses on its own after `days`; a ban holds until an admin lifts it. */
export type AccountAction = { kind: "SUSPEND"; days: number } | { kind: "BAN" };

export const SUSPENSION_PRESET_DAYS = [7, 30, 90] as const;
const MAX_SUSPENSION_DAYS = 365;
const MIN_REASON_LENGTH = 5;
const GENERIC_FAILURE = "That didn't go through. Please try again.";

const validDays = (days: number) =>
  Number.isInteger(days) && days >= 1 && days <= MAX_SUSPENSION_DAYS;

/**
 * The one dialog that suspends or bans an account. The suspension length shows
 * only once Suspend is picked. Both cancel the account's bookings, so both say
 * how many and ask for CANCEL. The caller posts the decision: `onConfirm`
 * throws to keep the dialog open with the message shown.
 */
export function AccountActionDialog({
  open,
  onOpenChange,
  userId,
  accountName,
  canBan,
  reason: givenReason,
  onConfirm,
}: Readonly<{
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The account acted on; its bookings are counted when the dialog opens. */
  userId: string;
  accountName: string;
  /** Banning needs its own grant; without it only Suspend is offered. */
  canBan: boolean;
  /** A reason the caller already collected; without one the dialog asks for it. */
  reason?: string;
  /** The decision, its reason and the word as typed; send that word, never a constant. */
  onConfirm: (
    action: AccountAction,
    reason: string,
    typed: string,
  ) => Promise<void> | void;
}>) {
  const [kind, setKind] = useState<AccountAction["kind"] | null>(null);
  const [days, setDays] = useState<number>(SUSPENSION_PRESET_DAYS[0]);
  const [typedReason, setTypedReason] = useState("");
  const [typedWord, setTypedWord] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const reasonId = useId();
  const daysId = useId();

  const reset = () => {
    setKind(null);
    setDays(SUSPENSION_PRESET_DAYS[0]);
    setTypedReason("");
    setTypedWord("");
    setError(null);
  };
  // The word confirms one action and length, so changing either clears it.
  const pickKind = (next: AccountAction["kind"]) => {
    setKind(next);
    setTypedWord("");
  };
  const pickDays = (next: number) => {
    setDays(next);
    setTypedWord("");
  };
  const setOpen = (next: boolean) => {
    // A request in flight cannot be abandoned by closing the dialog.
    if (pending) return;
    if (!next) reset();
    onOpenChange(next);
  };

  const reason = (givenReason ?? typedReason).trim();
  const ready =
    kind !== null &&
    (kind === "BAN" || validDays(days)) &&
    typedWord === TYPED_CONFIRM_WORDS.cancel &&
    reason.length >= MIN_REASON_LENGTH;

  const confirm = async () => {
    if (!ready || kind === null) return;
    setPending(true);
    setError(null);
    try {
      await onConfirm(
        kind === "BAN" ? { kind: "BAN" } : { kind: "SUSPEND", days },
        reason,
        typedWord,
      );
      setPending(false);
      reset();
      onOpenChange(false);
    } catch (error_) {
      setPending(false);
      setError(
        error_ instanceof Error && error_.message
          ? error_.message
          : GENERIC_FAILURE,
      );
    }
  };

  let confirmLabel = "Confirm";
  if (kind === "SUSPEND") confirmLabel = "Suspend account";
  if (kind === "BAN") confirmLabel = "Ban account";

  return (
    <ResponsiveModal open={open} onOpenChange={setOpen}>
      <ResponsiveModalContent className="sm:max-w-md">
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (!pending) void confirm();
          }}
        >
          <ResponsiveModalHeader>
            <ResponsiveModalTitle>
              {canBan
                ? `Suspend or ban ${accountName}`
                : `Suspend ${accountName}`}
            </ResponsiveModalTitle>
            <ResponsiveModalDescription>
              The account loses access and chat.
            </ResponsiveModalDescription>
          </ResponsiveModalHeader>

          <CancelImpactNotice userId={userId} />

          <RadioGroup
            aria-label="Account action"
            value={kind ?? ""}
            onValueChange={(value) =>
              pickKind(value === "BAN" ? "BAN" : "SUSPEND")
            }
            disabled={pending}
          >
            <Label className="flex items-start gap-3 font-normal">
              <RadioGroupItem value="SUSPEND" className="mt-0.5" />
              <span>
                <span className="block font-medium">Suspend</span>
                <span className="block text-sm text-muted-foreground">
                  Access returns on its own when the suspension ends.
                </span>
              </span>
            </Label>
            {canBan && (
              <Label className="flex items-start gap-3 font-normal">
                <RadioGroupItem value="BAN" className="mt-0.5" />
                <span>
                  <span className="block font-medium">Ban</span>
                  <span className="block text-sm text-muted-foreground">
                    Permanent until an admin lifts it.
                  </span>
                </span>
              </Label>
            )}
          </RadioGroup>

          {kind === "SUSPEND" && (
            <div className="space-y-1.5">
              <Label htmlFor={daysId}>Suspension length in days</Label>
              <div className="flex flex-wrap items-center gap-2">
                {SUSPENSION_PRESET_DAYS.map((preset) => (
                  <Button
                    key={preset}
                    type="button"
                    className="min-h-10"
                    variant={days === preset ? "default" : "outline"}
                    aria-pressed={days === preset}
                    onClick={() => pickDays(preset)}
                    disabled={pending}
                  >
                    {preset} days
                  </Button>
                ))}
                <Input
                  id={daysId}
                  type="number"
                  min={1}
                  max={MAX_SUSPENSION_DAYS}
                  step={1}
                  className="min-h-10 w-24"
                  value={Number.isFinite(days) ? days : ""}
                  // An empty or fractional entry is not a length; Confirm waits for a whole number.
                  onChange={(e) =>
                    pickDays(
                      e.target.value === ""
                        ? Number.NaN
                        : Number(e.target.value),
                    )
                  }
                  disabled={pending}
                />
              </div>
              {!validDays(days) && (
                <p className="text-xs text-muted-foreground">
                  A whole number of days from 1 to {MAX_SUSPENSION_DAYS}.
                </p>
              )}
            </div>
          )}

          {givenReason === undefined ? (
            <div className="space-y-1.5">
              <Label htmlFor={reasonId}>Reason</Label>
              <Textarea
                id={reasonId}
                value={typedReason}
                onChange={(e) => setTypedReason(e.target.value)}
                disabled={pending}
                rows={3}
              />
              <p className="text-xs text-muted-foreground">
                At least {MIN_REASON_LENGTH} characters. This is kept in the
                activity log.
              </p>
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">
              Reason:{" "}
              <span className="whitespace-pre-wrap break-words text-foreground">
                {reason}
              </span>
            </p>
          )}

          <TypedConfirmField
            word={TYPED_CONFIRM_WORDS.cancel}
            value={typedWord}
            onChange={setTypedWord}
            disabled={pending}
          />

          {error && (
            <p role="alert" className="text-sm text-destructive">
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
              Cancel
            </Button>
            <Button
              type="submit"
              variant="destructive"
              className="min-h-10"
              disabled={pending || !ready}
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
