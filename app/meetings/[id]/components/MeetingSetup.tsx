"use client";

import { toast } from "@/components/ui/use-toast";
import {
  CallingState,
  OwnCapability,
  useCall,
  useCallStateHooks,
  VideoPreview,
} from "@stream-io/video-react-sdk";
import { Mic, MicOff, Video, VideoOff } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useSession } from "@/lib/auth-client";
import { isOneToManyAppointmentType } from "@/lib/meetings/room-ready";
import { cn } from "@/utils/tailwind";
import {
  createMicLevelMeter,
  SPEAKING_THRESHOLD,
} from "@/lib/stream/audio-level";
import {
  formatScheduledAt,
  formatTimeOfDay,
  sessionHeading,
  sessionSubheading,
  useSessionClock,
  useSessionInfo,
} from "../session-info";
import { pingHostLive } from "../host-live-ping";
import { toJoinFailure, type JoinFailure } from "../join-failure";
import { bookingBack } from "./booking-links";
import { DeviceSelects } from "./DeviceSelects";
import { ExitMeetingButton } from "./ExitMeetingButton";
import { JoinFailureCard } from "./JoinFailureCard";
import { LobbyEndedPanel } from "./LobbyEndedPanel";
import {
  RecordingConsentNotice,
  silentLobbyText,
} from "./RecordingConsentNotice";
import { FOCUS, HEADLINE, roomButton, Spinner } from "./ui";
import { useRecordingNotice } from "../hooks/useRecordingNotice";

interface MeetingSetupProps {
  setIsSetupComplete: (value: boolean) => void;
  /** Stream call id, so the lobby can fetch this session's recording notice. */
  meetingId: string;
  role?: "host" | "participant" | null;
  /** A host-side presenter who is not the plan's host: the session is not theirs to announce. */
  coPresenter?: boolean;
  /** Re-runs the join flow; the server's end-reason policy decides what an ended room offers. */
  onCallEnded: () => void;
}

const initialsOf = (name: string) =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? "")
    .join("");

function DeviceToggle({
  on,
  label,
  Icon,
  onClick,
}: Readonly<{
  on: boolean;
  label: string;
  Icon: typeof Mic;
  onClick: () => void;
}>) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={on}
      className={cn(
        "inline-flex min-h-12 flex-1 items-center justify-center gap-2 whitespace-nowrap rounded-xl px-4 font-bold sm:flex-none",
        on ? "rm-btn text-white" : "bg-red-100 text-red-900 hover:bg-red-200",
        FOCUS,
      )}
    >
      <Icon aria-hidden className="h-5 w-5" />
      {label}
    </button>
  );
}

const MeetingSetup = ({
  setIsSetupComplete,
  meetingId,
  role,
  coPresenter = false,
  onCallEnded,
}: MeetingSetupProps) => {
  const call = useCall();
  // Only the plan's host announces the session; a co-presenter joins without it.
  const announcesLive = role === "host" && !coPresenter;
  const {
    useMicrophoneState,
    useCameraState,
    useCallEndedAt,
    useOwnCapabilities,
  } = useCallStateHooks();
  const callEndedAt = useCallEndedAt();
  // A webinar or class viewer may not publish until a host brings them on stage.
  const capabilities = useOwnCapabilities() ?? [];
  const listenOnly =
    capabilities.length > 0 && !capabilities.includes(OwnCapability.SEND_AUDIO);
  const micState = useMicrophoneState();
  const camState = useCameraState();

  // Device state is read from the SDK rather than mirrored into local booleans,
  // which could disagree with the hardware after a failed toggle.
  const isMicOn = micState.isEnabled;
  const isCameraOn = camState.isEnabled;
  const micStream = micState.mediaStream;

  // The bar is driven through a ref rather than state: at one setState per
  // animation frame React re-rendered the whole lobby ~60x/second, and the
  // bar's own CSS transition then fought the updates. Only the caption, which
  // changes rarely, is state.
  const micBarRef = useRef<HTMLDivElement | null>(null);
  const [isSpeaking, setIsSpeaking] = useState(false);
  const [isJoining, setIsJoining] = useState(false);
  const [joinFailure, setJoinFailure] = useState<JoinFailure | null>(null);
  // One automatic check per ended call id, so a room the server still admits cannot loop.
  const checkedEndedCid = useRef<string | null>(null);

  const recordingChoice = useRecordingNotice(meetingId);

  const info = useSessionInfo(role);
  const clock = useSessionClock(info.startsAt, info.endsAt);
  const { data: session } = useSession();
  const zone = session?.user?.timezone ?? null;
  const scheduledAt = formatScheduledAt(info.startsAt, zone);
  const endsAt = formatTimeOfDay(info.endsAt, zone);
  // The person you are meeting; a host of a group session sees the offering instead.
  const isGroup = isOneToManyAppointmentType(info.appointmentType);
  const isClassRoom = info.appointmentType === "CLASS";
  const heading =
    isGroup && role === "host"
      ? (info.offeringTitle ?? info.fallbackTitle)
      : sessionHeading(info);
  const subheading =
    isGroup && role === "host" ? null : sessionSubheading(info);
  const when =
    clock.phase === "in-progress" || clock.phase === "overrunning"
      ? "Happening now"
      : clock.status;
  const intro = [info.typeLabel, when].filter(Boolean);
  const back = bookingBack(info.appointmentId);
  const myName = session?.user?.name ?? "";

  const initDevices = useCallback(async () => {
    try {
      await camState.camera.disable();
      if (listenOnly) await micState.microphone.disable();
      else await micState.microphone.enable();
    } catch (error) {
      console.error("Error initializing devices:", error);
    }
  }, [camState.camera, micState.microphone, listenOnly]);

  useEffect(() => {
    if (call) {
      initDevices();
    }
  }, [call, initDevices]);

  useEffect(() => {
    setIsSpeaking(false);
    if (micBarRef.current) micBarRef.current.style.width = "0%";
    if (!isMicOn || !micStream) return;

    // The stream is Stream's own (`useMicrophoneState().mediaStream`), so the
    // meter observes it and never owns it — see lib/stream/audio-level.
    return createMicLevelMeter(micStream, (level) => {
      if (micBarRef.current) {
        micBarRef.current.style.width = `${Math.max(level * 100, 2)}%`;
      }
      setIsSpeaking(level >= SPEAKING_THRESHOLD);
    });
  }, [isMicOn, micStream]);

  useEffect(() => {
    if (!callEndedAt || !call || checkedEndedCid.current === call.cid) return;
    checkedEndedCid.current = call.cid;
    onCallEnded();
  }, [callEndedAt, call, onCallEnded]);

  const handleJoinMeeting = async () => {
    if (callEndedAt) return;
    try {
      setIsJoining(true);
      setJoinFailure(null);
      if (call) {
        switch (call.state.callingState) {
          case CallingState.JOINED:
            toast({
              title: "Already joined meeting",
              description: "You are already connected to this meeting.",
            });
            setIsSetupComplete(true);
            return;

          case CallingState.JOINING:
            toast({
              title: "Joining in progress",
              description: "Please wait while we connect you to the meeting.",
            });
            return;

          case CallingState.RECONNECTING:
            toast({
              title: "Reconnecting to meeting",
              description: "Please wait while we reconnect you to the meeting.",
            });
            return;

          case CallingState.IDLE:
            await call.join();
            if (announcesLive) pingHostLive(meetingId);
            setIsSetupComplete(true);
            return;

          default:
            await call.join();
            if (announcesLive) pingHostLive(meetingId);
            setIsSetupComplete(true);
            return;
        }
      }
    } catch (error) {
      console.error("Error joining meeting:", error);
      // A call that ended mid-join shows the ended panel instead.
      if (!call?.state.endedAt) setJoinFailure(toJoinFailure(error));
    } finally {
      setIsJoining(false);
    }
  };

  const toggleCamera = async () => {
    try {
      await camState.camera.toggle();
    } catch (error) {
      console.error("Error toggling camera:", error);
    }
  };

  const toggleMic = async () => {
    try {
      await micState.microphone.toggle();
    } catch (error) {
      console.error("Error toggling microphone:", error);
    }
  };

  const footnote = () => {
    if (listenOnly) return silentLobbyText(recordingChoice.notice, isClassRoom);
    return isCameraOn
      ? "Others will see and hear you."
      : "You join with your camera off. You can turn it on any time.";
  };

  const primaryAction = () => {
    if (callEndedAt) {
      return (
        <LobbyEndedPanel
          meetingId={meetingId}
          isHost={role === "host"}
          onCheckAgain={onCallEnded}
        />
      );
    }
    if (joinFailure) {
      return (
        <JoinFailureCard
          variant="inline"
          kind={joinFailure.kind}
          detail={joinFailure.message}
          isRetrying={isJoining}
          onRetry={handleJoinMeeting}
        />
      );
    }
    return (
      <div>
        <button
          type="button"
          onClick={handleJoinMeeting}
          disabled={isJoining}
          className={roomButton("main", "rm-ink w-full text-lg text-white")}
        >
          {isJoining && <Spinner />}
          {isJoining ? "Joining…" : "Join now"}
        </button>
        <p className="mt-2.5 text-center text-[0.9375rem] text-zinc-700">
          {footnote()}
        </p>
      </div>
    );
  };

  return (
    <div className="rm-page flex min-h-dvh w-full flex-col text-white">
      <div className="px-4 pt-3 md:px-8">
        <ExitMeetingButton href={back.href} label={back.label} />
      </div>

      <div className="mx-auto grid w-full max-w-[88rem] flex-1 content-center items-center gap-x-14 gap-y-7 px-4 pb-10 pt-4 md:px-8 lg:grid-cols-[minmax(0,1.5fr)_minmax(20rem,1fr)]">
        <div className="grid gap-4">
          <div className="meeting-lobby-preview relative aspect-video w-full overflow-hidden rounded-3xl bg-zinc-800 landscape-compact:max-h-[55dvh]">
            <VideoPreview mirror={true} />
            {!isCameraOn && (
              <div className="absolute inset-0 grid place-items-center bg-zinc-800 p-6 text-center">
                <div>
                  <span
                    aria-hidden
                    className="mx-auto grid h-20 w-20 place-items-center rounded-full bg-zinc-600 text-2xl font-bold"
                  >
                    {initialsOf(myName)}
                  </span>
                  <p className="mt-3 font-semibold">
                    {listenOnly && !isClassRoom
                      ? "You’ll watch and listen"
                      : "Your camera is off"}
                  </p>
                </div>
              </div>
            )}
          </div>

          {!listenOnly && (
            <div className="flex flex-wrap gap-2">
              <DeviceToggle
                on={isMicOn}
                label={isMicOn ? "Mic on" : "Mic off"}
                Icon={isMicOn ? Mic : MicOff}
                onClick={() => void toggleMic()}
              />
              <DeviceToggle
                on={isCameraOn}
                label={isCameraOn ? "Camera on" : "Camera off"}
                Icon={isCameraOn ? Video : VideoOff}
                onClick={() => void toggleCamera()}
              />
            </div>
          )}

          {!listenOnly && !micState.hasBrowserPermission && (
            <p
              role="alert"
              className="rounded-xl bg-amber-200 px-4 py-3 text-[0.9375rem] font-semibold text-black"
            >
              Your browser is blocking the microphone. Tap the lock beside the
              address, allow the microphone, and come back here.
            </p>
          )}

          {isMicOn && !listenOnly && (
            <div className="flex items-center gap-3">
              <Mic aria-hidden className="h-5 w-5 shrink-0" />
              <div
                aria-hidden
                className="rm-meter h-2.5 min-w-0 flex-1 overflow-hidden rounded-full bg-zinc-700"
              >
                <div
                  ref={micBarRef}
                  className="h-full bg-white"
                  style={{ width: "0%" }}
                />
              </div>
              <p className="text-[0.9375rem]">
                {isSpeaking
                  ? "We can hear you"
                  : "Say something to check your microphone"}
              </p>
            </div>
          )}

          <DeviceSelects
            listenOnly={listenOnly}
            className="hidden sm:grid-cols-3 lg:grid"
          />
        </div>

        <div className="rm-silver grid gap-6 rounded-3xl p-5 text-zinc-950 shadow-2xl sm:p-7">
          <div>
            {intro.length > 0 && (
              <p className="text-zinc-700">{intro.join(". ")}.</p>
            )}
            <h1
              className={cn(
                HEADLINE,
                "mt-1.5 text-balance text-[clamp(1.875rem,3vw,2.75rem)] leading-none [overflow-wrap:anywhere]",
              )}
            >
              {heading}
            </h1>
            {subheading && <p className="mt-2.5 text-lg">{subheading}</p>}
            {scheduledAt && (
              <p className="mt-1 text-zinc-700">
                {endsAt ? `${scheduledAt}, until ${endsAt}` : scheduledAt}
              </p>
            )}
          </div>

          <RecordingConsentNotice choice={recordingChoice} />

          {primaryAction()}
        </div>

        <DeviceSelects listenOnly={listenOnly} className="lg:hidden" />
      </div>
    </div>
  );
};

export default MeetingSetup;
