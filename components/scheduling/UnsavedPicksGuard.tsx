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
 * Asks before the expert leaves the grid with picks that are not saved. The
 * picks are kept for this browser tab either way, so the question is only
 * whether to go now.
 */
export function UnsavedPicksGuard({ active }: Readonly<{ active: boolean }>) {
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
            The times you picked are not saved to the booking yet. They are kept
            in this browser tab, and checked again when you come back.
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
