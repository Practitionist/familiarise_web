"use client";

import { useState } from "react";

import { TextField } from "@/components/dashboard/form/fields";
import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { toOperatorWallTime } from "@/lib/time/operator-zone";
import { TYPED_CONFIRM_WORDS } from "@/lib/ui/typed-confirm";

import type { MaintenancePhase, MaintenanceState } from "./maintenance-schemas";
import type { MaintenanceInput } from "./useMaintenance";

/** What the operator is about to do to the site. */
export type SiteChange =
  | "pause"
  | "offline"
  | "offline-again"
  | "words"
  | "back-to-pause"
  | "open"
  | "open-again";

const MIN_REASON = 5;

const NOW: Record<MaintenancePhase, string> = {
  OFF: "The site is open now.",
  DEGRADED: "Booking and payments are paused now.",
  OFFLINE: "The site is offline now.",
};

/** What stops while the site is paused; `lib/maintenance-edge.ts` holds the list. */
export const PAUSED_EFFECT =
  "People can still look around, but they can’t book, pay, cancel or join a call. Refunds and payouts wait too.";
export const OFFLINE_EFFECT =
  "Everyone sees a closed page, and every job stops, until you open the site again.";

const COPY: Record<
  SiteChange,
  { title: string; description: string; confirm: string; warning?: string }
> = {
  pause: {
    title: "Pause booking and payments?",
    description: "Everyone sees your words at the top of every page.",
    confirm: "Pause them",
    warning: PAUSED_EFFECT,
  },
  offline: {
    title: "Take the site offline?",
    description: "Everyone sees a closed page with your words on it.",
    confirm: "Take it offline",
    warning: `${OFFLINE_EFFECT} Bookings are not cancelled.`,
  },
  "offline-again": {
    title: "Try to take it offline again?",
    description: "For when a part of it didn’t work the first time.",
    confirm: "Take it offline",
    warning: OFFLINE_EFFECT,
  },
  words: {
    title: "Change what people read?",
    description: "It changes on the site as soon as you save it.",
    confirm: "Save it",
  },
  "back-to-pause": {
    title: "Let people look around again?",
    description: "The closed page goes away, and your words stay up.",
    confirm: "Let them in",
    warning: PAUSED_EFFECT,
  },
  open: {
    title: "Open the site?",
    description:
      "People can use everything again, your words go away, and jobs start running.",
    confirm: "Open it",
  },
  "open-again": {
    title: "Finish opening the site?",
    description:
      "For when a part of it still looks closed. It runs the last step of the opening again.",
    confirm: "Finish opening it",
  },
};

/** One change to the whole site: the words people read, when it should be over, and going offline behind a typed word. */
export function ChangeSiteDialog({
  change,
  state,
  moved,
  onConfirm,
  onClose,
}: Readonly<{
  change: SiteChange;
  state: MaintenanceState;
  /** The site is no longer as it was when this opened: say so, and send nothing. */
  moved: boolean;
  /** Throws a refusal, which the dialog shows. */
  onConfirm: (input: MaintenanceInput, typed?: string) => Promise<void>;
  onClose: () => void;
}>) {
  const [reason, setReason] = useState(state.reason ?? "");
  const [estimatedEnd, setEstimatedEnd] = useState(() =>
    toOperatorWallTime(state.estimatedEnd),
  );
  const copy = COPY[change];
  const closing = change === "offline" || change === "offline-again";
  // Opening the site shows nobody anything, so its words are for the log alone.
  const opening = change === "open" || change === "open-again";
  if (moved) {
    return (
      <ConfirmDialog
        open
        wide
        onOpenChange={(open) => !open && onClose()}
        title="The site changed while you had this open"
        description={`${NOW[state.phase]} This step no longer fits, so it won’t be sent again.`}
        confirmLabel="Start again"
        onConfirm={() => undefined}
      />
    );
  }
  return (
    <ConfirmDialog
      open
      wide
      onOpenChange={(open) => !open && onClose()}
      title={copy.title}
      description={copy.description}
      confirmLabel={copy.confirm}
      canConfirm={reason.trim().length >= MIN_REASON}
      tone={closing ? "destructive" : "default"}
      requireTyped={closing ? TYPED_CONFIRM_WORDS.offline : undefined}
      warning={copy.warning}
      onConfirm={({ typed }) =>
        onConfirm({ reason: reason.trim(), estimatedEnd }, typed)
      }
    >
      <div className="space-y-1.5">
        <Label htmlFor="site-reason">
          {opening ? "Why" : "What people read"}
        </Label>
        <Textarea
          id="site-reason"
          value={reason}
          onChange={(event) => setReason(event.target.value)}
          rows={3}
          aria-describedby="site-reason-note"
        />
        <p id="site-reason-note" className="text-[13px] text-muted-foreground">
          At least {MIN_REASON} characters. Kept in the activity log.
        </p>
      </div>
      {!opening && (
        <TextField
          id="site-end"
          label="When it should be over (India time)"
          type="datetime-local"
          value={estimatedEnd}
          onChange={setEstimatedEnd}
          hint="People read it. It doesn’t open the site by itself."
        />
      )}
    </ConfirmDialog>
  );
}
