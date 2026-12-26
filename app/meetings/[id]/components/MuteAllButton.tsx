"use client";

import { useState } from "react";
import {
  OwnCapability,
  useCall,
  useCallStateHooks,
} from "@stream-io/video-react-sdk";
import { VolumeX } from "lucide-react";

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { useToast } from "@/hooks/use-toast";

import { ASK_FOOTER, ASK_PANEL, ASK_TEXT, ASK_TITLE, roomButton } from "./ui";

/** Host control that mutes every participant's microphone after a confirm; Stream enforces the capability again server-side. */
export function MuteAllButton() {
  const call = useCall();
  const { toast } = useToast();
  const { useHasPermissions } = useCallStateHooks();
  const canMuteUsers = useHasPermissions(OwnCapability.MUTE_USERS);
  const [isMuting, setIsMuting] = useState(false);

  if (!canMuteUsers || !call) return null;

  const muteEveryone = async () => {
    if (isMuting) return;
    setIsMuting(true);
    try {
      await call.muteAllUsers("audio");
      toast({
        title: "Everyone is muted",
        description: "Participants can unmute themselves when they speak.",
      });
    } catch {
      toast({
        title: "Could not mute everyone",
        description: "Please try again.",
        variant: "destructive",
      });
    } finally {
      setIsMuting(false);
    }
  };

  return (
    <AlertDialog>
      <AlertDialogTrigger asChild>
        <button
          type="button"
          data-testid="mute-all-button"
          disabled={isMuting}
          className={roomButton("ghost")}
        >
          <VolumeX aria-hidden className="h-5 w-5" />
          Mute everyone
        </button>
      </AlertDialogTrigger>
      <AlertDialogContent className={ASK_PANEL}>
        <AlertDialogHeader>
          <AlertDialogTitle className={ASK_TITLE}>
            Mute everyone?
          </AlertDialogTitle>
          <AlertDialogDescription className={ASK_TEXT}>
            Every participant&apos;s microphone is turned off. They can turn it
            back on themselves.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter className={ASK_FOOTER}>
          <AlertDialogAction
            data-testid="mute-all-confirm"
            className={roomButton("main")}
            onClick={() => void muteEveryone()}
          >
            Mute everyone
          </AlertDialogAction>
          <AlertDialogCancel
            className={roomButton("ghost", "mt-0 text-white hover:text-white")}
          >
            Stay in the call
          </AlertDialogCancel>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
