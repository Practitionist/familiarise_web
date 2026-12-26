"use client";

import { useState } from "react";
import type {
  ConsentAudience,
  ConsentDecision,
  RecordingNotice,
} from "@/lib/stream/recording-consent-contract";
import { cn } from "@/utils/tailwind";

import type { RecordingChoice } from "../hooks/useRecordingNotice";
import { FOCUS } from "./ui";

/** What saying yes or no means for each person; the in-call choice shows the same words. */
export const CONSENT_COPY: Record<ConsentAudience, string> = {
  LEARNER:
    "Your expert can record this session, with your voice and video, only if you allow it. You can join either way.",
  HOST: "The recording is shared with the learner. You can be heard and seen in it only if you allow it. If you say no you can still join, but you can't speak while a recording is running.",
  SPEAKER:
    "The recording is shared with everyone enrolled. You can be heard and seen in it only if you allow it. If you say no you can still join, but you can't speak while a recording is running.",
  VIEWER:
    "The recording is shared with everyone enrolled. You join as a viewer, so you are not heard or seen in it. If you ask to speak, you need to allow recording first.",
};

const ANSWERED: Record<ConsentDecision, string> = {
  GRANTED: "You allowed recording. You can change this at any time.",
  DECLINED: "You will not be recorded. You can change this at any time.",
};

const CHOICES: { decision: ConsentDecision; label: string }[] = [
  { decision: "GRANTED", label: "Allow recording" },
  { decision: "DECLINED", label: "Don't record me" },
];

/** What the lobby says to someone who can't be heard: a viewer, or a host or speaker a running recording keeps silent. */
export function silentLobbyText(
  notice: RecordingNotice | null,
  isClassRoom = false,
): string {
  if (!notice?.required || notice.audience === "VIEWER") {
    if (isClassRoom) {
      return "You’ll join with your microphone and camera off. Once the class starts, you can turn them on, or raise your hand if the room is locked.";
    }
    return "You'll join to listen and watch. Raise your hand in the room to ask to speak.";
  }
  return notice.decision === "GRANTED"
    ? "You allowed recording, so you can turn on your microphone once you join."
    : "This session is being recorded, so you'll join without being heard until you allow recording.";
}

/** The lobby's recording question. It never blocks joining: no answer means not recorded. */
export function RecordingConsentNotice({
  choice,
}: Readonly<{ choice: RecordingChoice }>) {
  const { status, notice, saving, decide } = choice;
  const [error, setError] = useState<string | null>(null);

  if (status === "failed") {
    return (
      <p role="status" className="text-zinc-700">
        We could not load the recording choice. Unless you allowed recording
        earlier, you will not be recorded.
      </p>
    );
  }
  if (!notice?.required) return null;

  const choose = async (decision: ConsentDecision) => {
    setError(null);
    const result = await decide(decision);
    if (result && !result.ok) setError(result.error);
  };

  return (
    <div>
      <h2 className="text-lg font-bold">This session may be recorded</h2>
      <p className="mt-1.5 text-zinc-700">{CONSENT_COPY[notice.audience]}</p>

      {/* Both answers look the same, so neither one is nudged. */}
      <div className="mt-3 grid gap-2 sm:grid-cols-2">
        {CHOICES.map(({ decision, label }) => (
          <button
            key={decision}
            type="button"
            disabled={saving || !notice.canChange}
            aria-pressed={notice.decision === decision}
            className={cn(
              "min-h-12 rounded-xl border-2 border-zinc-500 px-4 font-bold disabled:opacity-60 aria-pressed:border-zinc-950 aria-pressed:bg-zinc-950 aria-pressed:text-white",
              FOCUS,
            )}
            onClick={() => void choose(decision)}
          >
            {label}
          </button>
        ))}
      </div>

      {notice.decision && (
        <p role="status" className="mt-2.5 text-zinc-700">
          {notice.canChange
            ? ANSWERED[notice.decision]
            : "You will not be recorded, and this can't be changed now: part of this session was already recorded when you said no."}
        </p>
      )}
      {error && (
        <p role="alert" className="mt-2 font-semibold text-red-700">
          {error}
        </p>
      )}
    </div>
  );
}
