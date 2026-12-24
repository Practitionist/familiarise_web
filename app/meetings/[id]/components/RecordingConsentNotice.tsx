"use client";

import { useState } from "react";
import { Video } from "lucide-react";

import { Button } from "@/components/ui/button";
import type {
  ConsentAudience,
  ConsentDecision,
  RecordingNotice,
} from "@/lib/stream/recording-consent-contract";
import { cn } from "@/utils/tailwind";

import type { RecordingChoice } from "../hooks/useRecordingNotice";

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
export function silentLobbyText(notice: RecordingNotice | null): string {
  if (!notice?.required || notice.audience === "VIEWER") {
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
      <p
        role="status"
        className="mt-4 rounded-xl border border-border bg-muted/40 p-4 text-xs text-muted-foreground"
      >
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
    <div
      className={cn(
        "mt-4 rounded-xl border p-4",
        notice.decision
          ? "border-border bg-muted/40"
          : "border-amber-500/40 bg-amber-500/10",
      )}
    >
      <div className="flex items-start gap-3">
        <Video
          className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground"
          aria-hidden="true"
        />
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium text-foreground">
            This session may be recorded
          </p>
          <p className="mt-1 text-xs text-muted-foreground">
            {CONSENT_COPY[notice.audience]}
          </p>

          {/* Both answers look the same, so neither one is nudged. */}
          <div className="mt-3 flex flex-wrap gap-2">
            {CHOICES.map(({ decision, label }) => (
              <Button
                key={decision}
                type="button"
                variant="outline"
                size="sm"
                disabled={saving || !notice.canChange}
                aria-pressed={notice.decision === decision}
                className="aria-pressed:border-foreground aria-pressed:bg-muted"
                onClick={() => void choose(decision)}
              >
                {label}
              </Button>
            ))}
          </div>

          {notice.decision && (
            <p role="status" className="mt-2 text-xs text-muted-foreground">
              {notice.canChange
                ? ANSWERED[notice.decision]
                : "You will not be recorded, and this can't be changed now: part of this session was already recorded when you said no."}
            </p>
          )}
          {error && (
            <p role="alert" className="mt-2 text-xs text-red-500">
              {error}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
