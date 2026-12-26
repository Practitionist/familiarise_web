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

import {
  ASK_FOOTER,
  ASK_PANEL,
  ASK_TEXT,
  ASK_TITLE,
  FOCUS,
  roomButton,
} from "./ui";
import type { StageState } from "./useStageControls";

/** The yes a recordable session needs before a hand goes up. */
export function AskToSpeakDialog({ stage }: Readonly<{ stage: StageState }>) {
  return (
    <AlertDialog
      open={stage.askingConsent}
      onOpenChange={(open) => {
        if (!stage.savingConsent) stage.setAskingConsent(open);
      }}
    >
      <AlertDialogContent className={ASK_PANEL}>
        <AlertDialogHeader>
          <AlertDialogTitle className={ASK_TITLE}>
            Allow recording to speak?
          </AlertDialogTitle>
          <AlertDialogDescription className={ASK_TEXT}>
            This session may be recorded and shared with everyone enrolled.
            While you are on stage your voice and video can be part of it. You
            can change your answer at any time.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter className={ASK_FOOTER}>
          <AlertDialogAction
            disabled={stage.savingConsent}
            className={roomButton("main")}
            onClick={(event) => {
              event.preventDefault();
              void stage.allowAndRaise();
            }}
          >
            Allow and raise hand
          </AlertDialogAction>
          <AlertDialogCancel
            disabled={stage.savingConsent}
            className={roomButton("ghost", "mt-0 text-white hover:text-white")}
          >
            Keep watching
          </AlertDialogCancel>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

const nameOf = (user: { name?: string; id: string }) => user.name || user.id;

/** A host's list of the people who would like to speak. */
export function StageRequestList({ stage }: Readonly<{ stage: StageState }>) {
  if (stage.requests.length === 0) return null;
  return (
    <section data-testid="permission-requests" className="mb-5">
      <h3 className="font-bold">
        Would like to speak ({stage.requests.length})
      </h3>
      <ul className="mt-1">
        {stage.requests.map((request) => (
          <li key={request.user.id} className="border-b border-white/15 py-3">
            <p className="font-semibold">{nameOf(request.user)}</p>
            <p className="mt-2 flex flex-wrap gap-2">
              <button
                type="button"
                aria-label={`Let them speak: ${nameOf(request.user)}`}
                onClick={() => void stage.approve(request)}
                className={roomButton("main", "min-h-10 px-4 py-1.5")}
              >
                Let them speak
              </button>
              <button
                type="button"
                aria-label={`Not now: ${nameOf(request.user)}`}
                onClick={() => void stage.decline(request)}
                className={`min-h-10 rounded-lg px-2 font-bold underline underline-offset-4 ${FOCUS}`}
              >
                Not now
              </button>
            </p>
          </li>
        ))}
      </ul>
    </section>
  );
}
