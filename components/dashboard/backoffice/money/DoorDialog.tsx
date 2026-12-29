"use client";

import { useState, type ReactNode } from "react";

import {
  SessionRefundNote,
  useSessionRefund,
} from "@/components/dashboard/backoffice/door-impact";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ReasonDialog } from "./ReasonDialog";
import { useOpsDoor } from "./ops-door";
import { fromOperatorWallTime } from "@/lib/time/operator-zone";
import type { TypedConfirmWord } from "@/lib/ui/typed-confirm";

/** One console door: where it posts, its copy, and any fields it asks for. */
export type Door = {
  url: string;
  title: string;
  description: string;
  confirm: string;
  body?: Record<string, unknown>;
  /** The make-up door also asks for a start time and the window bypass. */
  extra?: "make-up";
  /** The toast after it goes through, from what the route answered; "Done" otherwise. */
  success?: (data: Record<string, unknown>) => string;
  /** The word the operator types; sent as `confirm`, which the route requires. */
  typed?: TypedConfirmWord;
  /** What the door does and whether it can be undone. */
  warning?: string;
  /** The class session the door cancels, whose refund the dialog shows first. */
  cancelsSession?: string;
};

/** The reason-gated dialog behind every class and sweep door, with its typed word where it has one. */
export function DoorDialog({
  door,
  invalidate,
  onClose,
  canConfirm = true,
  refusalCopy,
  children,
}: Readonly<{
  door: Door | null;
  invalidate: readonly (readonly unknown[])[];
  onClose: () => void;
  canConfirm?: boolean;
  refusalCopy?: Readonly<Record<string, string>>;
  /** Shown above the reason, such as the refund a cancel will send. */
  children?: ReactNode;
}>) {
  const [startsAt, setStartsAt] = useState("");
  const [bypass, setBypass] = useState(false);
  const mutation = useOpsDoor({
    success: door?.success ?? "Done",
    invalidate,
    onDone: onClose,
    refusalCopy,
    failure: door
      ? `Couldn't ${door.confirm.charAt(0).toLowerCase()}${door.confirm.slice(1)}`
      : undefined,
  });
  const refund = useSessionRefund(door?.cancelsSession, "CANCEL_SESSION");
  if (!door) return null;
  const isMakeUp = door.extra === "make-up";
  // Back-office times are India time, whatever the computer is set to.
  const makeUpAt = fromOperatorWallTime(startsAt);
  const extraBody = (): Record<string, unknown> =>
    isMakeUp ? { startsAt: makeUpAt?.toISOString(), bypassWindow: bypass } : {};
  return (
    <ReasonDialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={door.title}
      description={door.description}
      confirmLabel={door.confirm}
      pending={mutation.isPending}
      canConfirm={
        canConfirm && refund.canConfirm && (!isMakeUp || makeUpAt !== null)
      }
      requireTyped={door.typed}
      warning={door.warning}
      onConfirm={(reason, typed) =>
        mutation.mutate({
          url: door.url,
          body: {
            ...door.body,
            ...extraBody(),
            ...(typed ? { confirm: typed } : {}),
            reason,
          },
        })
      }
    >
      {children}
      <SessionRefundNote refund={refund} />
      {isMakeUp && (
        <>
          <div className="space-y-1.5">
            <Label htmlFor="makeup-at">Make-up starts at (India time)</Label>
            <Input
              id="makeup-at"
              type="datetime-local"
              value={startsAt}
              onChange={(e) => setStartsAt(e.target.value)}
            />
          </div>
          <div className="flex items-center gap-2">
            <Checkbox
              id="makeup-bypass"
              checked={bypass}
              onCheckedChange={(c) => setBypass(c === true)}
            />
            <Label htmlFor="makeup-bypass">
              Allow a date past the 14-day window
            </Label>
          </div>
        </>
      )}
    </ReasonDialog>
  );
}
