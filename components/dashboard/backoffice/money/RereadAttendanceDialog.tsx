"use client";

import { OccurrenceOutcome } from "@prisma/client";
import { z } from "zod";

import { SESSION_OUTCOME_LABEL } from "@/lib/labels/session-labels";
import { ReasonDialog } from "./ReasonDialog";
import { useOpsDoor } from "./ops-door";

/** The route's answer; anything else words as a plain "done". */
const rereadAnswerSchema = z.object({
  result: z.enum([
    "settled",
    "too-early",
    "not-final",
    "expired",
    "unavailable",
    "out-of-time",
  ]),
  verdict: z
    .object({
      outcome: z.nativeEnum(OccurrenceOutcome),
      deliveredMinutes: z.number().nullable(),
    })
    .nullable(),
});

const NOT_STORED: Record<
  Exclude<z.infer<typeof rereadAnswerSchema>["result"], "settled">,
  string
> = {
  "too-early": "The call's record is not final yet; try again later.",
  "not-final": "The call still shows as live or incomplete; try again later.",
  expired: "The video provider no longer holds this call's record.",
  unavailable: "The video provider did not answer; try again in a few minutes.",
  "out-of-time":
    "The video provider took too long to answer, so nothing was stored; check again.",
};

/** How the toast words the re-read's answer. */
export function rereadToast(data: Record<string, unknown>): string {
  const parsed = rereadAnswerSchema.safeParse(data);
  if (!parsed.success) return "Attendance checked again";
  const { result, verdict } = parsed.data;
  if (result !== "settled") return NOT_STORED[result];
  if (!verdict) return "The call's attendance record is stored.";
  const label = SESSION_OUTCOME_LABEL[verdict.outcome];
  const minutes =
    verdict.deliveredMinutes === null
      ? ""
      : `, ${verdict.deliveredMinutes} minutes delivered`;
  return `The call's attendance record is stored. It reads as ${label}${minutes}; set the outcome to apply it.`;
}

/** The `session.reread-attendance` door: stores the video call's attendance record and says what it shows. */
export function RereadAttendanceDialog({
  occurrenceId,
  invalidate,
  onClose,
}: Readonly<{
  occurrenceId: string;
  invalidate: readonly (readonly unknown[])[];
  onClose: () => void;
}>) {
  const door = useOpsDoor({
    success: rereadToast,
    invalidate,
    onDone: onClose,
  });
  return (
    <ReasonDialog
      open
      onOpenChange={(o) => !o && onClose()}
      title="Re-check who attended this session"
      description="Reads the video call's record of who was in the call again and stores it. It does not change the outcome or move money."
      confirmLabel="Re-check attendance"
      pending={door.isPending}
      onConfirm={(reason) =>
        door.mutate({
          url: `/api/admin/sessions/${occurrenceId}/attendance`,
          body: { reason },
        })
      }
    />
  );
}
