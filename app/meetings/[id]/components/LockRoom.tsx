"use client";

import { Lock, LockOpen } from "lucide-react";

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
import { cn } from "@/utils/tailwind";

import { listNames } from "./class-room-copy";
import {
  ASK_FOOTER,
  ASK_PANEL,
  ASK_TEXT,
  ASK_TITLE,
  BarButton,
  roomButton,
  Spinner,
} from "./ui";
import type { StageState } from "./useStageControls";

/** A host's one lock control: it names what a press does, and its padlock shows how the room is now. */
export function LockButton({
  stage,
  className,
}: Readonly<{ stage: StageState; className?: string }>) {
  const { lockControl, roomLocked } = stage;
  if (!lockControl || roomLocked === null) return null;
  const Padlock = roomLocked ? Lock : LockOpen;
  return (
    <BarButton
      data-testid="lock-room-button"
      label={roomLocked ? "Unlock room" : "Lock room"}
      look={roomLocked ? "on" : "plain"}
      aria-busy={lockControl.isChanging}
      aria-disabled={lockControl.isChanging}
      className={cn("aria-disabled:opacity-60", className)}
      icon={
        lockControl.isChanging ? (
          <Spinner className="h-6 w-6" />
        ) : (
          <Padlock className="h-6 w-6" />
        )
      }
      onClick={lockControl.press}
    />
  );
}

/** Asked only when a lock would cut off someone who is speaking. */
export function LockRoomDialog({ stage }: Readonly<{ stage: StageState }>) {
  const control = stage.lockControl;
  if (!control) return null;
  return (
    <AlertDialog
      open={control.isConfirming}
      onOpenChange={(open) => {
        if (!open) control.cancel();
      }}
    >
      <AlertDialogContent className={ASK_PANEL}>
        <AlertDialogHeader>
          <AlertDialogTitle className={ASK_TITLE}>
            Lock the room?
          </AlertDialogTitle>
          <AlertDialogDescription className={ASK_TEXT}>
            This turns off the microphone and camera of{" "}
            {listNames(control.cutOff.map(({ name }) => name))}. You and your
            co-presenters can still speak.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter className={ASK_FOOTER}>
          <AlertDialogAction
            data-testid="lock-room-confirm"
            className={roomButton("main")}
            onClick={control.confirm}
          >
            Lock the room
          </AlertDialogAction>
          <AlertDialogCancel
            className={roomButton("ghost", "mt-0 text-white hover:text-white")}
          >
            Keep it open
          </AlertDialogCancel>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
