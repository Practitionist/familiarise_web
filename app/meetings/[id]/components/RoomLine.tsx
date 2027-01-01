"use client";

import {
  SfuModels,
  useCall,
  useCallStateHooks,
} from "@stream-io/video-react-sdk";

import { useToast } from "@/hooks/use-toast";
import {
  applyIncomingVideoSetting,
  resolveIncomingVideoSetting,
} from "@/lib/stream/incoming-video";
import { cn } from "@/utils/tailwind";

import type { SessionInfo } from "../session-info";
import { listNames, LOCK_UNCONFIRMED } from "./class-room-copy";
import { letThem } from "./StageControls";
import { FOCUS, Spinner } from "./ui";
import { useOverrun } from "./useOverrun";
import type { StageState } from "./useStageControls";

type Tone = "plain" | "amber" | "red";

interface LineAction {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  busy?: boolean;
  testId?: string;
  name?: string;
}

interface Line {
  tone: Tone;
  text: string;
  actions?: LineAction[];
  testId?: string;
  phase?: string;
}

const useNoLocal = () => undefined;
const useNoParticipants = () => [];
const useNoIncoming = () => ({ enabled: true, preferredResolution: undefined });

/** Their own weak connection, and video Stream paused to protect it. */
function useConnection() {
  const hooks = useCallStateHooks();
  const useLocalParticipant = hooks.useLocalParticipant ?? useNoLocal;
  const useParticipants = hooks.useParticipants ?? useNoParticipants;
  const useIncomingVideoSettings =
    hooks.useIncomingVideoSettings ?? useNoIncoming;
  const local = useLocalParticipant();
  const participants = useParticipants();
  const incoming = useIncomingVideoSettings();

  const paused = participants.filter((participant) =>
    participant.pausedTracks?.includes(SfuModels.TrackType.VIDEO),
  );
  return {
    isPoor: local?.connectionQuality === SfuModels.ConnectionQuality.POOR,
    pausedNames: paused.map((p) => p.name || p.userId).filter(Boolean),
    incoming: resolveIncomingVideoSetting(incoming),
  };
}

const TONES: Record<Tone, string> = {
  plain: "rm-soft text-white",
  amber: "bg-amber-200 text-black",
  red: "bg-red-200 text-black",
};

/**
 * The one line above the picture: only the most important thing that is true now.
 * It reads the clock and the connection itself, so neither re-renders the picture.
 */
export function RoomLine({
  info,
  isHost,
  stage,
  waitingCount,
}: Readonly<{
  info: SessionInfo;
  isHost: boolean;
  stage: StageState;
  /** How many others are already in the room. */
  waitingCount: number;
}>) {
  const call = useCall();
  const { toast } = useToast();
  const connection = useConnection();
  const overrun = useOverrun({
    callId: call?.id ?? null,
    startsAt: info.startsAt,
    endsAt: info.endsAt,
    baseEndsAt: info.baseEndsAt,
    extendedSeconds: info.extendedSeconds,
    extensionsUsed: info.extensionsUsed,
  });

  const useLessData = () => {
    if (!call) return;
    // One step down each time: a smaller picture first, then sound alone.
    const next = connection.incoming === "480p" ? "off" : "480p";
    applyIncomingVideoSetting(call, next);
    toast({
      title:
        next === "off" ? "Video is off for you" : "You're receiving less video",
      description: "You can change it back in More, under Video you receive.",
    });
  };

  const timeLine = (): Line | null => {
    if (overrun.phase === "hidden" || !overrun.label) return null;
    const actions: LineAction[] =
      isHost && overrun.canExtend
        ? [
            {
              label: "Add 15 minutes, free",
              onClick: () => void overrun.extend(),
              busy: overrun.isExtending,
              testId: "extend-session-button",
            },
          ]
        : [];
    return {
      tone: overrun.phase === "cap-imminent" ? "red" : "amber",
      text:
        isHost && overrun.isExtended
          ? `${overrun.label} 15 minutes were added.`
          : overrun.label,
      actions,
      testId: "overrun-banner",
      phase: overrun.phase,
    };
  };

  const requestLine = (): Line | null => {
    const [first, ...more] = stage.requests;
    if (!first) return null;
    const name = first.user.name || first.user.id;
    const rest = more.length > 0 ? ` ${more.length} more in People.` : "";
    return {
      tone: "plain",
      text: `${name} would like to ${stage.wantsToShare(first) ? "share their screen" : "speak"}.${rest}`,
      actions: [
        {
          label: letThem(stage, first),
          name: `${letThem(stage, first)}: ${name}`,
          onClick: () => void stage.approve(first),
        },
        {
          label: "Not now",
          name: `Not now: ${name}`,
          onClick: () => void stage.decline(first),
        },
      ],
      testId: "request-line",
    };
  };

  /** Whom a lock may not have silenced, by name or because its answer was lost; the same lock tries again. */
  const stillHeardLine = (): Line | null => {
    const control = stage.lockControl;
    if (!control) return null;
    const names = control.stillHeard.map(({ name }) => name);
    if (names.length === 0 && !control.isUnconfirmed) return null;
    return {
      tone: "amber",
      text:
        names.length > 0
          ? `The room is locked, but ${listNames(names)} may still be heard.`
          : LOCK_UNCONFIRMED,
      actions: [
        {
          label: "Try again",
          name: `Try again to mute ${names.length > 0 ? "them" : "everyone"}`,
          onClick: control.retry,
          busy: control.isChanging,
          testId: "retry-lock",
        },
      ],
      testId: "still-heard-line",
    };
  };

  /** What a learner who can speak in a class is told; in an open room their own buttons say it all. */
  const onStageLine = (): Line | null => {
    if (!stage.isOnStage) return null;
    if (!stage.isClassRoom || stage.isSpeaker) {
      return {
        tone: "plain",
        text: "You’re on stage. Everyone can see and hear you.",
      };
    }
    return stage.roomLocked
      ? { tone: "plain", text: "The host has let you speak." }
      : null;
  };

  const pick = (): Line | null => {
    if (stage.awaitingGoLive && isHost) {
      const kind = info.appointmentType === "CLASS" ? "class" : "webinar";
      const waiting =
        waitingCount === 1
          ? " 1 person is waiting."
          : waitingCount > 1
            ? ` ${waitingCount} people are waiting.`
            : "";
      if (stage.startsLiveFrom) {
        const host = info.hostName?.split(" ")[0] ?? "the host";
        return {
          tone: "plain",
          text: `Only ${host} can start the ${kind} before ${stage.startsLiveFrom}. You can start it from then.${waiting}`,
          testId: "backstage-banner",
        };
      }
      return {
        tone: "plain",
        text: `Nobody can see or hear you yet.${waiting}`,
        actions: [
          {
            label: `Start the ${kind}`,
            onClick: () => void stage.goLive(),
            busy: stage.isGoingLive,
            testId: "go-live-button",
          },
        ],
        testId: "backstage-banner",
      };
    }
    const time = timeLine();
    if (time?.tone === "red") return time;
    const stillHeard = stillHeardLine();
    if (stillHeard) return stillHeard;
    if (stage.lockNews) {
      return { tone: "plain", text: stage.lockNews, testId: "lock-news" };
    }
    if (connection.isPoor) {
      return {
        tone: "amber",
        text: "Your connection is weak. Taking less video keeps the sound steady.",
        actions:
          connection.incoming === "off"
            ? []
            : [{ label: "Use less data", onClick: useLessData }],
      };
    }
    const request = requestLine();
    if (request) return request;
    if (time) return time;
    if (stage.hasRaisedHand) {
      return {
        tone: "plain",
        text:
          stage.roomLocked === false
            ? "Your hand is up. The host can see that you’d like to speak."
            : "Your hand is up. The host will ask you to turn on your microphone.",
      };
    }
    if (connection.pausedNames.length > 0) {
      return {
        tone: "plain",
        text:
          connection.pausedNames.length === 1
            ? `${connection.pausedNames[0]}’s video is paused so the sound stays clear. It comes back by itself.`
            : "Some video is paused so the sound stays clear. It comes back by itself.",
      };
    }
    if (stage.mutedText) {
      return { tone: "plain", text: stage.mutedText, testId: "lock-news" };
    }
    return onStageLine();
  };

  const line = pick();

  return (
    <div role="status" aria-live="polite" className="px-3 md:px-6">
      {line && (
        <div
          data-testid={line.testId}
          data-phase={line.phase}
          className={cn(
            "mb-3 flex flex-wrap items-center gap-x-4 gap-y-2 rounded-xl px-4 py-2.5 text-[0.9375rem] landscape-compact:mb-2 landscape-compact:py-1.5",
            TONES[line.tone],
          )}
        >
          <span className="min-w-0 flex-1 basis-60 font-semibold">
            {line.text}
          </span>
          {line.actions?.map((action, index) => (
            <button
              key={action.label}
              type="button"
              aria-label={action.name}
              data-testid={action.testId}
              disabled={action.disabled || action.busy}
              onClick={action.onClick}
              className={cn(
                "inline-flex min-h-10 items-center gap-2 rounded-lg px-4 font-bold disabled:opacity-60",
                index > 0 && "px-2 underline underline-offset-4",
                index === 0 &&
                  (line.tone === "plain"
                    ? "bg-white text-black"
                    : "bg-black text-white"),
                FOCUS,
              )}
            >
              {action.busy && <Spinner className="h-4 w-4" />}
              {action.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
