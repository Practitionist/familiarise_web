"use client";

import { useState, useEffect, useRef } from "react";
import { useCall } from "@stream-io/video-react-sdk";
import { Circle, Square, Loader2 } from "lucide-react";
import { cn } from "@/utils/tailwind";
import { useToast } from "@/hooks/use-toast";
import {
  FileActionError,
  friendlyErrorFromResponse,
  friendlyFileError,
} from "@/lib/documents/file-errors";
import { useSessionInfo } from "../session-info";
import type { RecordingChoice } from "../hooks/useRecordingNotice";
import RecordingChoiceButton from "./RecordingChoiceButton";

interface RecordingControlsProps {
  meetingId: string;
  recordingEnabled: boolean;
  showOnlyButton?: boolean;
  showOnlyIndicator?: boolean;
  isHost?: boolean;
  /** This person's own recording answer, shown beside the indicator. */
  choice?: RecordingChoice;
}

/** How long a start/stop waits for Stream's recording event before re-reading the call. */
export const RECORDING_ACK_TIMEOUT_MS = 15_000;

const RecordingControls = ({
  meetingId,
  recordingEnabled: _recordingEnabled,
  showOnlyButton = false,
  showOnlyIndicator = false,
  isHost: isHostProp,
  choice,
}: RecordingControlsProps) => {
  const call = useCall();
  const { toast } = useToast();
  const { isHost: sessionIsHost } = useSessionInfo();
  const [isRecording, setIsRecording] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  // Set once a start/stop POST succeeded; the ack fallback re-reads only then.
  const [awaitingAck, setAwaitingAck] = useState(false);
  const [ackAttempt, setAckAttempt] = useState(0);
  const [recordingDuration, setRecordingDuration] = useState(0);

  // Derive host control from call metadata (`useSessionInfo`) so org experts and co-presenters can record.
  const isHost = isHostProp ?? sessionIsHost;

  // Ref to avoid stale closure in call event handlers
  const isRecordingRef = useRef(isRecording);
  useEffect(() => {
    isRecordingRef.current = isRecording;
  }, [isRecording]);

  // The host mounts a button-only and an indicator copy; only one may announce.
  const announces = !showOnlyButton;

  // Subscribe to call recording state changes
  useEffect(() => {
    if (!call) return;

    const checkRecordingState = () => {
      const callState = call.state;
      const recording = callState.recording;
      setIsRecording(!!recording);
    };

    checkRecordingState();

    const unsubscribe = call.on("call.recording_started", () => {
      setIsRecording(true);
      setIsLoading(false);
      if (announces)
        toast({
          title: "Recording Started",
          description: "The session is now being recorded.",
        });
    });

    const unsubscribeStopped = call.on("call.recording_stopped", () => {
      setIsRecording(false);
      setIsLoading(false);
      setRecordingDuration(0);
      if (announces)
        // Neutral: a consent decline also stops the recording, and discards it.
        toast({ title: "Recording stopped." });
    });

    const unsubscribeFailed = call.on("call.recording_failed", () => {
      setIsRecording(false);
      setIsLoading(false);
      if (announces)
        toast({
          title: "Recording Failed",
          description: "There was an error with the recording.",
          variant: "destructive",
        });
    });

    const unsubscribeUpdated = call.on("call.updated", () => {
      const recording = call.state.recording;
      if (recording && !isRecordingRef.current) {
        setIsRecording(true);
        setIsLoading(false);
      } else if (!recording && isRecordingRef.current) {
        setIsRecording(false);
        setIsLoading(false);
        setRecordingDuration(0);
      }
    });

    return () => {
      unsubscribe();
      unsubscribeStopped();
      unsubscribeFailed();
      unsubscribeUpdated();
    };
  }, [call, toast, announces]);

  // An accepted start/stop waits for the socket event; if none arrives, re-read the call, and
  // keep the button pending (re-reading again) while that read fails.
  useEffect(() => {
    if (!isLoading || !awaitingAck || !call) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      call.get().then(
        () => {
          if (cancelled) return;
          setIsRecording(Boolean(call.state.recording));
          setIsLoading(false);
        },
        () => {
          if (!cancelled) setAckAttempt((n) => n + 1);
        },
      );
    }, RECORDING_ACK_TIMEOUT_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [isLoading, awaitingAck, ackAttempt, call]);

  // Recording duration timer
  useEffect(() => {
    let interval: ReturnType<typeof setInterval> | undefined;

    if (isRecording) {
      interval = setInterval(() => {
        setRecordingDuration((prev) => prev + 1);
      }, 1000);
    }

    return () => {
      if (interval) clearInterval(interval);
    };
  }, [isRecording]);

  const formatDuration = (seconds: number) => {
    const hrs = Math.floor(seconds / 3600);
    const mins = Math.floor((seconds % 3600) / 60);
    const secs = seconds % 60;

    if (hrs > 0) {
      return `${hrs.toString().padStart(2, "0")}:${mins.toString().padStart(2, "0")}:${secs.toString().padStart(2, "0")}`;
    }
    return `${mins.toString().padStart(2, "0")}:${secs.toString().padStart(2, "0")}`;
  };

  const handleStartRecording = async () => {
    if (!call || isLoading) return;

    setIsLoading(true);
    setAwaitingAck(false);

    try {
      const response = await fetch("/api/stream/recordings/start", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          meetingId,
        }),
      });

      if (!response.ok) {
        throw new FileActionError(await friendlyErrorFromResponse(response));
      }
      setAwaitingAck(true);
    } catch (error) {
      setIsLoading(false);
      const friendly =
        error instanceof FileActionError
          ? { title: error.title, description: error.message }
          : friendlyFileError("NETWORK");
      toast({
        title: friendly.title,
        description: friendly.description,
        variant: "destructive",
      });
    }
  };

  const handleStopRecording = async () => {
    if (!call || isLoading) return;

    setIsLoading(true);
    setAwaitingAck(false);

    try {
      const response = await fetch("/api/stream/recordings/stop", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          meetingId,
        }),
      });

      if (!response.ok) {
        throw new FileActionError(await friendlyErrorFromResponse(response));
      }
      setAwaitingAck(true);
    } catch (error) {
      setIsLoading(false);
      const friendly =
        error instanceof FileActionError
          ? { title: error.title, description: error.message }
          : friendlyFileError("NETWORK");
      toast({
        title: friendly.title,
        description: friendly.description,
        variant: "destructive",
      });
    }
  };

  if (!isHost || showOnlyIndicator) {
    // Said only of an answer that was read: until then the page does not know.
    const notice = choice?.notice;
    const stopPending = notice?.stopPending === true;
    const notRecorded =
      notice?.required === true &&
      notice.decision !== "GRANTED" &&
      !stopPending;
    return (
      <div className="flex items-center gap-2">
        {isRecording && (
          <div
            className="flex items-center gap-2 px-3 py-2 bg-red-500/20 rounded-lg border border-red-500/30"
            title="Recording in progress"
          >
            <Circle className="w-3 h-3 fill-red-500 text-red-500 animate-pulse" />
            <span className="text-sm font-medium text-red-400">
              REC {formatDuration(recordingDuration)}
            </span>
          </div>
        )}
        {isRecording && notRecorded && (
          <span role="status" className="text-xs text-zinc-300">
            You are not being recorded
          </span>
        )}
        {stopPending && (
          <span role="alert" className="max-w-xs text-xs text-amber-300">
            Your choice is saved, but the recording has not stopped yet. We keep
            trying. Turn your microphone and camera off, or leave the call.
          </span>
        )}
        {isRecording && choice?.status === "failed" && (
          <span role="alert" className="text-xs text-amber-300">
            We could not check whether you are recorded.{" "}
            <button
              type="button"
              className="underline underline-offset-2"
              onClick={choice.reload}
            >
              Check again
            </button>
          </span>
        )}
        {choice && (
          <RecordingChoiceButton choice={choice} isRecording={isRecording} />
        )}
      </div>
    );
  }

  // If showOnlyButton is true, only render the recording button
  if (showOnlyButton) {
    return (
      <button
        onClick={isRecording ? handleStopRecording : handleStartRecording}
        disabled={isLoading}
        className={cn(
          "w-[46px] h-[46px] rounded-full transition-all duration-200 flex items-center justify-center",
          "bg-zinc-800 hover:bg-zinc-700",
          isLoading && "opacity-50 cursor-not-allowed",
        )}
        title={isRecording ? "Stop Recording" : "Start Recording"}
      >
        {isLoading ? (
          <Loader2 className="w-5 h-5 animate-spin text-white" />
        ) : isRecording ? (
          <Square className="w-4 h-4 fill-red-500 text-red-500" />
        ) : (
          <div className="w-4 h-4 rounded-full bg-red-500" />
        )}
      </button>
    );
  }

  // Default: render both button and indicator together
  return (
    <div className="flex items-center gap-2">
      {/* Recording indicator when active */}
      {isRecording && (
        <div className="flex items-center gap-2 px-3 py-2 bg-red-500/20 rounded-lg border border-red-500/30 mr-1">
          <Circle className="w-3 h-3 fill-red-500 text-red-500 animate-pulse" />
          <span className="text-sm font-medium text-red-400">
            {formatDuration(recordingDuration)}
          </span>
        </div>
      )}

      {/* Recording control button */}
      <button
        onClick={isRecording ? handleStopRecording : handleStartRecording}
        disabled={isLoading}
        className={cn(
          "p-3 rounded-full transition-all duration-200 flex items-center justify-center",
          "bg-zinc-800 hover:bg-zinc-700",
          isLoading && "opacity-50 cursor-not-allowed",
        )}
        title={isRecording ? "Stop Recording" : "Start Recording"}
      >
        {isLoading ? (
          <Loader2 className="w-5 h-5 animate-spin text-white" />
        ) : isRecording ? (
          <Square className="w-4 h-4 fill-red-500 text-red-500" />
        ) : (
          <div className="w-4 h-4 rounded-full bg-red-500" />
        )}
      </button>
    </div>
  );
};

export default RecordingControls;
