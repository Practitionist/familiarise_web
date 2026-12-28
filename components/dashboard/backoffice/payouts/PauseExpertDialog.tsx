"use client";

import { useDoor } from "@/components/dashboard/backoffice/money/ops-door";
import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { z } from "zod";

const paused = z.object({
  onTheirWay: z.object({ notice: z.string().nullable() }),
});

/** Pauses one expert's payouts, or starts them again. */
export function PauseExpertDialog({
  expert,
  pause,
  invalidate,
  onClose,
}: Readonly<{
  expert: { profileId: string; name: string };
  /** True pauses; false starts them again. */
  pause: boolean;
  invalidate: readonly (readonly unknown[])[];
  onClose: () => void;
}>) {
  const door = useDoor(invalidate);
  const { profileId, name } = expert;
  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={
        pause ? `Pause payouts to ${name}?` : `Start payouts to ${name} again?`
      }
      description={
        pause
          ? "None is made, approved or sent to them until you start again. Nothing is rejected, and what is already on its way to the bank can’t be called back. They read that payouts are paused, never why."
          : "What waited goes out with the next payout runs, inside the day’s limits. You may be asked to sign in again."
      }
      confirmLabel={pause ? "Pause payouts" : "Start again"}
      tone={pause ? "destructive" : "default"}
      requireReason={{ label: "Why" }}
      onConfirm={async ({ reason }) => {
        await door(
          `/api/admin/payout-controls/experts/${profileId}/${pause ? "pause" : "resume"}`,
          { reason },
          (data) => {
            if (!pause) return `Payouts to ${name} are running again`;
            const notice = paused.safeParse(data).data?.onTheirWay.notice;
            const after = notice ? ` ${notice}` : "";
            return `Payouts to ${name} are paused.${after}`;
          },
        );
      }}
    />
  );
}
