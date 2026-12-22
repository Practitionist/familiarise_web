"use client";

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { useLeaveGuard } from "@/hooks/use-leave-guard";

/**
 * Asks before the expert leaves the grid with picks that are not saved, and
 * says what leaving costs: nothing when the picks are kept for this browser
 * tab, the picks themselves when the browser could not store them.
 */
export function UnsavedPicksGuard({
  active,
  picksKept,
}: Readonly<{
  active: boolean;
  /** The picks are stored for the tab, so they come back on return. */
  picksKept: boolean;
}>) {
  const { pendingHref, leave, stay } = useLeaveGuard(active);
  return (
    <AlertDialog
      open={pendingHref !== null}
      onOpenChange={(open) => {
        if (!open) stay();
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Leave without saving your picks?</AlertDialogTitle>
          <AlertDialogDescription>
            {picksKept
              ? "The times you picked are not saved to the booking yet. They are kept in this browser tab, and checked again when you come back."
              : "The times you picked are not saved to the booking yet, and this browser could not keep them. If you leave, they are lost."}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Stay</AlertDialogCancel>
          <AlertDialogAction onClick={leave}>Leave</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
