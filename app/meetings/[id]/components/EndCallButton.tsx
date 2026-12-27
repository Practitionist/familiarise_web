"use client";

import { useCallback, useRef, useState } from "react";
import { useCall } from "@stream-io/video-react-sdk";
import { PhoneOff } from "lucide-react";

import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { useToast } from "@/hooks/use-toast";
import { leaveCallAndReleaseMedia } from "@/lib/stream/media-teardown";

import { useSessionInfo } from "../session-info";
import {
  ASK_FOOTER,
  ASK_PANEL,
  ASK_TEXT,
  ASK_TITLE,
  BarButton,
  roomButton,
  Spinner,
} from "./ui";

/** Upper bound on POST /api/meetings/[id]/end before releasing local media and moving on. */
const END_CALL_TIMEOUT_MS = 10_000;
const EARLY_END_WARNING_THRESHOLD_MS = 10 * 60 * 1000;

interface CallExitButtonProps {
  isHost: boolean;
  onLeaveForSelf: () => Promise<void> | void;
  onEnding?: () => void;
  /** The end was asked for and media is released; `closed` is false when the room did not close. */
  onEnded: (closed: boolean) => void;
}

/**
 * The one way out of a live room. It asks first: an attendee leaves, and a host
 * chooses between leaving (the room stays open) and ending it for everyone.
 */
export function CallExitButton({
  isHost,
  onLeaveForSelf,
  onEnding,
  onEnded,
}: Readonly<CallExitButtonProps>) {
  const call = useCall();
  const info = useSessionInfo();
  const { toast } = useToast();
  const [open, setOpen] = useState(false);
  const [isEnding, setIsEnding] = useState(false);
  const endingRef = useRef(false);

  const handleEndForEveryone = useCallback(async () => {
    if (endingRef.current) return;
    endingRef.current = true;
    setIsEnding(true);
    onEnding?.();

    let closed = true;
    try {
      if (call?.id) {
        const response = await fetch(
          `/api/meetings/${encodeURIComponent(call.id)}/end`,
          { method: "POST", signal: AbortSignal.timeout(END_CALL_TIMEOUT_MS) },
        );
        if (!response.ok) {
          throw new Error(`End call failed with status ${response.status}`);
        }
      }
    } catch (error) {
      closed = false;
      console.error("Error ending call:", error);
      toast({
        title: "Could not close room cleanly",
        description:
          "Leaving locally instead — the room will close automatically shortly.",
        variant: "destructive",
      });
    } finally {
      try {
        await leaveCallAndReleaseMedia(call);
      } catch (error) {
        console.error("Error releasing media while ending call:", error);
      }
      setIsEnding(false);
      endingRef.current = false;
      setOpen(false);
      onEnded(closed);
    }
  }, [call, onEnding, onEnded, toast]);

  const remainingMs = info.endsAt ? info.endsAt.getTime() - Date.now() : 0;
  const remainingMinutes =
    remainingMs > EARLY_END_WARNING_THRESHOLD_MS
      ? Math.round(remainingMs / 60_000)
      : 0;

  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (!isEnding) setOpen(next);
      }}
    >
      <AlertDialogTrigger asChild>
        <BarButton
          data-testid={
            isHost ? "host-exit-call-trigger" : "participant-leave-call-button"
          }
          aria-label={isHost ? "Leave or end call" : "Leave call"}
          label="Leave"
          look="leave"
          className="lg:ml-3"
          icon={<PhoneOff className="h-6 w-6" />}
        />
      </AlertDialogTrigger>
      <AlertDialogContent className={ASK_PANEL}>
        <AlertDialogHeader>
          <AlertDialogTitle className={ASK_TITLE}>
            {isHost ? "Leave, or end it for everyone?" : "Leave the call?"}
          </AlertDialogTitle>
          <AlertDialogDescription className={ASK_TEXT}>
            {!isHost && "You can come back while the session is running."}
            {isHost &&
              remainingMinutes > 0 &&
              `${remainingMinutes} minutes of this booking are left. Ending it disconnects everyone.`}
            {isHost &&
              remainingMinutes === 0 &&
              "Ending it disconnects everyone and stops the recording."}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter className={ASK_FOOTER}>
          <div>
            <button
              type="button"
              data-testid={
                isHost ? "host-leave-only-button" : "confirm-leave-call-button"
              }
              disabled={isEnding}
              onClick={() => {
                setOpen(false);
                void onLeaveForSelf();
              }}
              className={roomButton(isHost ? "ghost" : "red", "w-full")}
            >
              {isHost ? "Just leave me" : "Leave"}
            </button>
            {isHost && (
              <p className="mt-1.5 text-center text-sm text-zinc-300">
                The room stays open, and you can come back.
              </p>
            )}
          </div>
          {isHost && (
            <div>
              <button
                type="button"
                data-testid="host-end-for-everyone-button"
                disabled={isEnding}
                onClick={() => void handleEndForEveryone()}
                className={roomButton("red", "w-full")}
              >
                {isEnding && <Spinner />}
                {isEnding ? "Ending the session…" : "End for everyone"}
              </button>
              <p className="mt-1.5 text-center text-sm text-zinc-300">
                Everyone is disconnected and any recording stops.
              </p>
            </div>
          )}
          <AlertDialogCancel
            disabled={isEnding}
            className={roomButton("ghost", "mt-0 text-white hover:text-white")}
          >
            Stay in the call
          </AlertDialogCancel>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

export default CallExitButton;
