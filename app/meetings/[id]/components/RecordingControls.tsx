"use client";

import { useState, useEffect, useRef } from "react";
import { useCall } from "@stream-io/video-react-sdk";
import { CircleDot } from "lucide-react";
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
import { BarButton, FOCUS, Spinner } from "./ui";

interface RecordingControlsProps {
  meetingId: string;
  recordingEnabled: boolean;
  showOnlyButton?: boolean;
  showOnlyIndicator?: boolean;
  isHost?: boolean;
  /** This person's own recording answer, shown beside the indicator. */
  choice?: RecordingChoice;
  className?: string;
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
  className,
}: RecordingControlsProps) => {
  const call = useCall();
  const { toast } = useToast();
  const { isHost: sessionIsHost } = useSessionInfo();
  const [isRecording, setIsRecording] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  // Set once a start/stop POST succeeded; the ack fallback re-reads only then.
  const [awaitingAck, setAwaitingAck] = useState(false);
  const [ackAttempt, setAckAttempt] = useState(0);

  // Derive host control from call metadata (`useSessionInfo`) so org experts and co-presenters can record.
  const isHost = isHostProp ?? sessionIsHost;

  // Ref to avoid stale closure in call event handlers
  const isRecordingRef = useRef(isRecording);
  useEffect(() => {
    isRecordingRef.current = isRecording;
  }, [isRecording]);

  // The room mounts button copies and one indicator; only the indicator announces.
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
      <div
        className={cn(
          "flex flex-wrap items-center gap-x-3 gap-y-1 text-[0.9375rem] empty:hidden",
          className,
        )}
      >
        {isRecording && (
          <span className="flex items-center gap-2 font-bold">
            <span aria-hidden className="h-2.5 w-2.5 rounded-full bg-red-500" />
            <span>Recording</span>
          </span>
        )}
        {isRecording && notRecorded && (
          <span role="status" className="text-zinc-300">
            You are not being recorded
          </span>
        )}
        {choice && (
          <RecordingChoiceButton choice={choice} isRecording={isRecording} />
        )}
        {isRecording && choice?.status === "failed" && (
          <span role="alert" className="text-amber-200">
            We could not check whether you are recorded.{" "}
            <button
              type="button"
              className={cn("underline underline-offset-4", FOCUS)}
              onClick={choice.reload}
            >
              Check again
            </button>
          </span>
        )}
        {stopPending && (
          <span
            role="alert"
            className="basis-full rounded-xl bg-red-200 px-4 py-2.5 font-semibold text-black"
          >
            Your choice is saved, but the recording has not stopped yet. We keep
            trying. Turn your microphone and camera off, or leave the call.
          </span>
        )}
      </div>
    );
  }

  return (
    <BarButton
      onClick={isRecording ? handleStopRecording : handleStartRecording}
      disabled={isLoading}
      title={isRecording ? "Stop Recording" : "Start Recording"}
      label={isRecording ? "Stop recording" : "Record"}
      className={className}
      icon={
        isLoading ? (
          <Spinner />
        ) : (
          <CircleDot className={cn("h-6 w-6", isRecording && "text-red-500")} />
        )
      }
    />
  );
};

export default RecordingControls;
