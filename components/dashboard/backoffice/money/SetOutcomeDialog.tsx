"use client";

import type { OccurrenceOutcome } from "@prisma/client";
import { useState } from "react";

import { Label } from "@/components/ui/label";
import {
  SessionRefundNote,
  useSessionRefund,
  useVoidWarning,
} from "@/components/dashboard/backoffice/door-impact";
import { voidWord } from "@/lib/backoffice/void-word";
import { SESSION_OUTCOME_LABEL } from "@/lib/labels/session-labels";
import { ReasonDialog } from "./ReasonDialog";
import { useOpsDoor } from "./ops-door";

const OUTCOMES = Object.keys(SESSION_OUTCOME_LABEL) as OccurrenceOutcome[];

/** The toast after an outcome is set: what the session is now marked as. */
export const OUTCOME_SET_TOAST: Record<OccurrenceOutcome, string> = {
  HELD: "Session marked as held",
  CUT_SHORT: "Session marked as cut short by the expert's side",
  PLATFORM_OUTAGE: "Session marked as lost to a platform outage",
  HOST_ABSENT: "Session marked as missed by the expert",
  LEARNER_ABSENT: "Session marked as missed by the learner",
  NOBODY_JOINED: "Session marked as joined by nobody",
  INCONCLUSIVE: "Session left waiting on a decision",
  OFFLINE: "Session marked as having no call on record",
};

/**
 * The `session.set-outcome` door for one session. A void that was
 * already made up or refunded is refused by the server; expert absent on a
 * consultation cancels the whole booking or voids the one session, with a strike.
 * Voiding a class or webinar session asks for REFUND.
 */
export function SetOutcomeDialog({
  occurrenceId,
  isGroupSession,
  initial,
  invalidate,
  onClose,
}: Readonly<{
  occurrenceId: string;
  /** A class or webinar, whose void refunds every paid seat. */
  isGroupSession: boolean;
  initial: OccurrenceOutcome;
  invalidate: readonly (readonly unknown[])[];
  onClose: () => void;
}>) {
  const [outcome, setOutcome] = useState<OccurrenceOutcome>(initial);
  const word = voidWord(isGroupSession, outcome);
  const warning = useVoidWarning(occurrenceId, word !== undefined);
  const refund = useSessionRefund(occurrenceId, outcome);
  const door = useOpsDoor({
    success: () => OUTCOME_SET_TOAST[outcome],
    invalidate,
    onDone: onClose,
  });
  return (
    <ReasonDialog
      open
      onOpenChange={(o) => !o && onClose()}
      title="Set this session's outcome"
      description={`A voided outcome owes the learner a make-up or a refund; a held or forfeit one does not. On a 1:1 consultation, "${SESSION_OUTCOME_LABEL.HOST_ABSENT}" records a strike for the expert and refunds the booking in full now. A booking still running, whose every live session is expert absent, is cancelled with that refund. A consultation that already completed, or whose session was already voided, is not cancelled: the session is voided and the booking is refunded in full now. An unpaid booking has nothing to refund, and a cancelled one keeps what its cancellation paid. Where none of these fits, the change is refused and the reason is shown.`}
      confirmLabel="Set outcome"
      pending={door.isPending}
      canConfirm={refund.canConfirm}
      requireTyped={word}
      confirmFor={outcome}
      warning={warning}
      onConfirm={(reason, typed) =>
        door.mutate({
          url: `/api/admin/sessions/${occurrenceId}/outcome`,
          body: { outcome, reason, ...(typed ? { confirm: typed } : {}) },
        })
      }
    >
      <div className="space-y-1.5">
        <Label htmlFor="session-outcome">Outcome</Label>
        <select
          id="session-outcome"
          className="w-full rounded-md border border-border bg-background px-2 py-1.5"
          value={outcome}
          onChange={(e) => setOutcome(e.target.value as OccurrenceOutcome)}
        >
          {OUTCOMES.map((o) => (
            <option key={o} value={o}>
              {SESSION_OUTCOME_LABEL[o]}
            </option>
          ))}
        </select>
      </div>
      <SessionRefundNote refund={refund} />
    </ReasonDialog>
  );
}
