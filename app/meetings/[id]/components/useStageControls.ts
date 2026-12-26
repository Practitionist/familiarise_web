"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  OwnCapability,
  type PermissionRequestEvent,
  useCall,
  useCallStateHooks,
} from "@stream-io/video-react-sdk";

import { useToast } from "@/hooks/use-toast";
import {
  isAwaitingHostGoLive,
  isOneToManyAppointmentType,
} from "@/lib/meetings/room-ready";
import { stageChangedEventSchema } from "@/lib/meetings/stage-qa";
import { filterStreamPublishPermissions } from "@/lib/stream/video-contracts";

import type { RecordingChoice } from "../hooks/useRecordingNotice";

interface StageControlsArgs {
  appointmentType: string | null;
  isHost: boolean;
  /** This person's recording answer; absent where the session is never recorded. */
  recordingChoice?: RecordingChoice;
}

const useDefaultTrue = () => true;
const useDefaultUndefined = () => undefined;

const stageUrl = (callId: string) =>
  `/api/meetings/${encodeURIComponent(callId)}/stage`;

/** Going live, raised hands and who is on stage, for the bar, the line and the People panel. */
export function useStageControls({
  appointmentType,
  isHost,
  recordingChoice,
}: StageControlsArgs) {
  const call = useCall();
  const { toast } = useToast();
  const hooks = useCallStateHooks();
  const useIsCallLive = hooks.useIsCallLive ?? useDefaultTrue;
  const useOwnCapabilities = hooks.useOwnCapabilities ?? useDefaultUndefined;
  const useCallSettings = hooks.useCallSettings ?? useDefaultUndefined;

  const isCallLive = useIsCallLive();
  const ownCapabilities = useOwnCapabilities();
  const settings = useCallSettings();

  const [requests, setRequests] = useState<PermissionRequestEvent[]>([]);
  const [isGoingLive, setIsGoingLive] = useState(false);
  const [hasRaisedHand, setHasRaisedHand] = useState(false);
  const [askingConsent, setAskingConsent] = useState(false);
  // True from raising a hand until an answer, a grant or lowering it.
  const awaitingAnswer = useRef(false);

  const forgetHand = useCallback(() => {
    awaitingAnswer.current = false;
    setHasRaisedHand(false);
  }, []);

  useEffect(() => {
    if (!call) return;
    const unsubRequest = call.on("call.permission_request", (event) => {
      setRequests((prev) => [
        ...prev.filter((item) => item.user.id !== event.user.id),
        event,
      ]);
    });
    const unsubUpdated = call.on("call.permissions_updated", (event) => {
      if (event?.user?.id && event.user.id !== call.currentUserId) return;
      setHasRaisedHand(false);
    });
    // Any answer settles the request in every host's list, so none is answered twice.
    const unsubChanged = call.on("custom", ({ custom }) => {
      const changed = stageChangedEventSchema.safeParse(custom);
      if (!changed.success) return;
      const { targetUserId, action } = changed.data;
      setRequests((prev) =>
        prev.filter((item) => item.user.id !== targetUserId),
      );
      if (
        action === "revoke" &&
        targetUserId === call.currentUserId &&
        awaitingAnswer.current
      ) {
        forgetHand();
        toast({
          title: "Not now",
          description:
            "The host can't bring you on just yet. You can raise your hand again later.",
        });
      }
    });
    return () => {
      unsubRequest?.();
      unsubChanged?.();
      unsubUpdated?.();
    };
  }, [call, toast, forgetHand]);

  const isOneToMany = isOneToManyAppointmentType(appointmentType);
  const awaitingGoLive = isAwaitingHostGoLive({
    appointmentType,
    isCallLive,
    isBackstageEnabled: Boolean(settings?.backstage?.enabled),
  });

  const canSendAudio = Boolean(
    ownCapabilities?.includes(OwnCapability.SEND_AUDIO),
  );
  const canSendVideo = Boolean(
    ownCapabilities?.includes(OwnCapability.SEND_VIDEO),
  );
  // A speaker who has not allowed a running recording is silent, not off the stage: their yes brings the voice back.
  const isSpeaker = recordingChoice?.notice?.audience === "SPEAKER";
  const runsTheRoom = isHost || isSpeaker || !isOneToMany;
  const needsStageRequest =
    isOneToMany &&
    !isHost &&
    !isSpeaker &&
    ownCapabilities !== undefined &&
    (!canSendAudio || !canSendVideo);

  useEffect(() => {
    if (canSendAudio && canSendVideo) forgetHand();
  }, [canSendAudio, canSendVideo, forgetHand]);

  // A voice given mid-session, on stage or to a host or speaker who allowed the recording, publishes nothing by
  // itself, so a microphone left on would only look live.
  const couldSpeak = useRef<boolean | undefined>(undefined);
  useEffect(() => {
    if (ownCapabilities === undefined) return;
    const granted = couldSpeak.current === false && canSendAudio;
    couldSpeak.current = canSendAudio;
    if (!granted) return;
    void call?.microphone.disable();
    toast({
      title: runsTheRoom ? "You can be heard now." : "You're on stage.",
      description: "Turn on your microphone to speak.",
    });
  }, [ownCapabilities, canSendAudio, runsTheRoom, call, toast]);

  // An attendee publishes only while on stage, so losing the right means a host took them off.
  const isOnStage = isOneToMany && !isHost && (canSendAudio || canSendVideo);
  const wasOnStage = useRef(false);
  useEffect(() => {
    if (wasOnStage.current && !isOnStage && !isSpeaker) {
      toast({
        title: "You're off the stage",
        description:
          "You can still watch. Raise your hand to ask to speak again.",
      });
    }
    wasOnStage.current = isOnStage;
  }, [isOnStage, isSpeaker, toast]);

  const fail = (title: string, error: unknown, fallback: string) =>
    toast({
      title,
      description: error instanceof Error ? error.message : fallback,
      variant: "destructive",
    });

  const goLive = async () => {
    if (!call || isGoingLive) return;
    setIsGoingLive(true);
    try {
      const response = await fetch(
        `/api/meetings/${encodeURIComponent(call.id)}/live`,
        { method: "POST" },
      );
      if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        throw new Error(body.error || "Could not start the live session.");
      }
      toast({
        title: "Session is now live",
        description: "Everyone waiting can now see and hear you.",
      });
    } catch (error) {
      fail("Could not go live", error, "Please try starting again.");
    } finally {
      setIsGoingLive(false);
    }
  };

  const raiseHand = async () => {
    if (!call) return;
    try {
      awaitingAnswer.current = true;
      await call.requestPermissions({
        permissions: [OwnCapability.SEND_AUDIO, OwnCapability.SEND_VIDEO],
      });
      setHasRaisedHand(true);
      toast({
        title: "Hand raised",
        description: "The host can see that you'd like to speak.",
      });
    } catch (error) {
      awaitingAnswer.current = false;
      fail("Request failed", error, "Could not ask to speak.");
    }
  };

  const lowerHand = async () => {
    if (!call) return;
    forgetHand();
    try {
      const response = await fetch(stageUrl(call.id), { method: "DELETE" });
      if (!response.ok) throw new Error("not sent");
      toast({
        title: "Hand lowered",
        description: "Your request to speak is withdrawn.",
      });
    } catch {
      toast({
        title: "Hand lowered",
        description:
          "We couldn't tell the host, so they may still see your request.",
        variant: "destructive",
      });
    }
  };

  const toggleHand = async () => {
    if (hasRaisedHand) return lowerHand();
    // Being on stage of a recordable session needs a yes, so the person is asked before the host is.
    if (
      recordingChoice?.notice?.required &&
      recordingChoice.notice.decision !== "GRANTED"
    ) {
      setAskingConsent(true);
      return;
    }
    await raiseHand();
  };

  const allowAndRaise = async () => {
    const result = await recordingChoice?.decide("GRANTED");
    if (!result) return;
    if (!result.ok) {
      toast({
        title: "Could not save your choice",
        description: result.error,
        variant: "destructive",
      });
      return;
    }
    setAskingConsent(false);
    await raiseHand();
  };

  const answer = async (
    request: PermissionRequestEvent,
    action: "grant" | "revoke",
  ) => {
    if (!call) return;
    const asked = filterStreamPublishPermissions(
      request.permissions.map(String),
    );
    try {
      const response = await fetch(stageUrl(call.id), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          targetUserId: request.user.id,
          action,
          permissions: asked.length > 0 ? asked : ["send-audio", "send-video"],
        }),
      });
      if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        throw new Error(
          body.error ||
            (action === "grant"
              ? "Could not let them speak"
              : "Could not decline request"),
        );
      }
      setRequests((prev) =>
        prev.filter((item) => item.user.id !== request.user.id),
      );
    } catch (error) {
      fail(
        action === "grant"
          ? "Could not let them speak"
          : "Could not decline request",
        error,
        "Please try again.",
      );
    }
  };

  return {
    awaitingGoLive,
    isGoingLive,
    goLive,
    /** Requests to speak that a host has not answered. */
    requests: isHost ? requests : [],
    approve: (request: PermissionRequestEvent) => answer(request, "grant"),
    decline: (request: PermissionRequestEvent) => answer(request, "revoke"),
    needsStageRequest: needsStageRequest && !awaitingGoLive,
    isOnStage,
    hasRaisedHand,
    toggleHand,
    askingConsent,
    setAskingConsent,
    allowAndRaise,
    savingConsent: Boolean(recordingChoice?.saving),
  };
}

export type StageState = ReturnType<typeof useStageControls>;
