"use client";

import { useState } from "react";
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
import type {
  ConsentAudience,
  ConsentDecision,
} from "@/lib/stream/recording-consent-contract";
import { cn } from "@/utils/tailwind";

import type { RecordingChoice } from "../hooks/useRecordingNotice";
import { CONSENT_COPY } from "./RecordingConsentNotice";
import {
  ASK_FOOTER,
  ASK_PANEL,
  ASK_TEXT,
  ASK_TITLE,
  FOCUS,
  roomButton,
  Spinner,
} from "./ui";

interface ChoiceCopy {
  trigger: string;
  title: string;
  description: string;
  confirm: string;
  done: string;
}

const ALLOW: Omit<ChoiceCopy, "description"> = {
  trigger: "Allow recording",
  title: "Allow this session to be recorded?",
  confirm: "Allow recording",
  done: "You allowed recording",
};

const WITHDRAW_VOICE: ChoiceCopy = {
  trigger: "Stop recording me",
  title: "Stop recording you?",
  description:
    "You are muted and off camera from now on, and the recording goes on without you. What was recorded earlier is kept. You stay in the call, and can speak again once you allow recording, or rejoin after it stops.",
  confirm: "Stop recording me",
  done: "You are not being recorded",
};

const WITHDRAW: Record<ConsentAudience, ChoiceCopy> = {
  LEARNER: {
    trigger: "Stop recording me",
    title: "Stop recording this session?",
    description:
      "The recording stops for everyone straight away, and everything captured so far is discarded. Your expert will not receive any recording of this session. You stay in the call.",
    confirm: "Stop and discard",
    done: "Recording stopped",
  },
  HOST: WITHDRAW_VOICE,
  SPEAKER: WITHDRAW_VOICE,
  VIEWER: {
    trigger: "Stop recording me",
    title: "Stop recording you?",
    description:
      "If you are on stage you leave it, and the recording goes on without you. What was recorded earlier is kept. You stay in the call as a viewer.",
    confirm: "Stop recording me",
    done: "You are not being recorded",
  },
};

/** Before a recording runs there is nothing to stop, only a yes to take back. */
const TAKE_BACK: Omit<ChoiceCopy, "done"> = {
  trigger: "Don't record me",
  title: "Take back your yes?",
  description:
    "You will not be recorded from now on. What was recorded earlier is kept. You stay in the call.",
  confirm: "Don't record me",
};

/** The in-call recording choice: gives or takes back this person's yes, one confirmation each way. */
export default function RecordingChoiceButton({
  choice,
  isRecording,
}: Readonly<{ choice: RecordingChoice; isRecording: boolean }>) {
  const { toast } = useToast();
  const [open, setOpen] = useState(false);
  const { notice, saving, decide } = choice;
  if (!notice?.required || !notice.canChange) return null;

  const allowed = notice.decision === "GRANTED";
  // A viewer is asked when they raise their hand; until then there is nothing to allow.
  if (!allowed && notice.audience === "VIEWER") return null;

  const withdraw = WITHDRAW[notice.audience];
  const copy: ChoiceCopy = !allowed
    ? { ...ALLOW, description: CONSENT_COPY[notice.audience] }
    : isRecording
      ? withdraw
      : { ...TAKE_BACK, done: "You will not be recorded" };
  const next: ConsentDecision = allowed ? "DECLINED" : "GRANTED";

  const confirm = async () => {
    const result = await decide(next);
    if (!result) return;
    if (!result.ok) {
      toast({
        title: allowed
          ? "Could not stop recording you"
          : "Could not save your choice",
        description: result.error,
        variant: "destructive",
      });
      return;
    }
    setOpen(false);
    // The page says so beside the recording sign until it is confirmed.
    if (result.stopPending) return;
    toast({
      title: result.recordingStopped ? "Recording stopped" : copy.done,
      ...(result.recordingStopped
        ? { description: "It will be discarded at your request." }
        : {}),
    });
  };

  return (
    <AlertDialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!saving) setOpen(nextOpen);
      }}
    >
      <AlertDialogTrigger asChild>
        <button
          type="button"
          className={cn(
            "min-h-10 rounded-lg font-semibold underline underline-offset-4",
            FOCUS,
          )}
        >
          {copy.trigger}
        </button>
      </AlertDialogTrigger>
      <AlertDialogContent className={ASK_PANEL}>
        <AlertDialogHeader>
          <AlertDialogTitle className={ASK_TITLE}>
            {copy.title}
          </AlertDialogTitle>
          <AlertDialogDescription className={ASK_TEXT}>
            {copy.description}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter className={ASK_FOOTER}>
          <AlertDialogAction
            disabled={saving}
            className={roomButton(allowed ? "red" : "main")}
            onClick={(event) => {
              event.preventDefault();
              void confirm();
            }}
          >
            {saving && <Spinner />}
            {copy.confirm}
          </AlertDialogAction>
          <AlertDialogCancel
            disabled={saving}
            className={roomButton("ghost", "mt-0 text-white hover:text-white")}
          >
            Cancel
          </AlertDialogCancel>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
