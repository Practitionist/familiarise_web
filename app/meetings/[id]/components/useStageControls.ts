"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  OwnCapability,
  type PermissionRequestEvent,
  useCall,
  useCallStateHooks,
} from "@stream-io/video-react-sdk";
import { z } from "zod";

import { useToast } from "@/hooks/use-toast";
import {
  isAwaitingHostGoLive,
  isOneToManyAppointmentType,
} from "@/lib/meetings/room-ready";
import { stageChangedEventSchema } from "@/lib/meetings/stage-qa";
import { filterStreamPublishPermissions } from "@/lib/stream/video-contracts";

import type { RecordingChoice } from "../hooks/useRecordingNotice";
import { formatTimeOfDay } from "../session-info";
import {
  DEVICE_WORD,
  type LockReader,
  type VoiceDevice,
  voiceLostCopy,
} from "./class-room-copy";
import { useClassVoice } from "./useClassVoice";
import { useLockControl } from "./useLockControl";
import { useLockNews } from "./useLockNews";
import { useRoomLock } from "./useRoomLock";

interface StageControlsArgs {
  appointmentType: string | null;
  isHost: boolean;
  /** Set for a host who may start the broadcast only from this time on. */
  startsLiveFrom?: Date | null;
  /** The viewer's time zone, for the times these controls name. */
  zone?: string | null;
  /** This person's recording answer; absent where the session is never recorded. */
  recordingChoice?: RecordingChoice;
}

/** A device pressed before the recording question, and the lock version it was pressed under. */
interface HeldPress {
  device: VoiceDevice;
  madeUnder: number;
}

const useDefaultTrue = () => true;
const useDefaultUndefined = () => undefined;

const refusalReason = z.object({ reason: z.string() });

const beforeStart = z.object({
  reason: z.literal("before_start"),
  startsAt: z.coerce.date(),
});

/** Whether a time is still ahead; turns false by itself when it comes. */
function useIsAhead(at: Date | null): boolean {
  const atMs = at?.getTime() ?? null;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (atMs === null) return;
    const left = atMs - Date.now();
    if (left <= 0) return setNow(Date.now());
    // A timer may fire a moment early, so the time itself is the floor.
    const id = setTimeout(() => setNow(Math.max(Date.now(), atMs)), left);
    return () => clearTimeout(id);
  }, [atMs]);
  return atMs !== null && now < atMs;
}

const stageUrl = (callId: string) =>
  `/api/meetings/${encodeURIComponent(callId)}/stage`;

const isShareRequest = ({ permissions }: PermissionRequestEvent) =>
  permissions.length > 0 &&
  permissions.every((permission) => permission === OwnCapability.SCREENSHARE);

/** Going live, raised hands, who is on stage and a class room's lock, for the bar, the line and the People panel. */
export function useStageControls({
  appointmentType,
  isHost,
  startsLiveFrom = null,
  zone = null,
  recordingChoice,
}: StageControlsArgs) {
  const call = useCall();
  const { toast } = useToast();
  const hooks = useCallStateHooks();
  const useIsCallLive = hooks.useIsCallLive ?? useDefaultTrue;
  const useOwnCapabilities = hooks.useOwnCapabilities ?? useDefaultUndefined;
  const useCallSettings = hooks.useCallSettings ?? useDefaultUndefined;

  const useCallingState = hooks.useCallCallingState ?? useDefaultUndefined;

  const isCallLive = useIsCallLive();
  const callingState = useCallingState();
  const ownCapabilities = useOwnCapabilities();
  const settings = useCallSettings();

  const [requests, setRequests] = useState<PermissionRequestEvent[]>([]);
  const [isGoingLive, setIsGoingLive] = useState(false);
  const [hasRaisedHand, setHasRaisedHand] = useState(false);
  /** What a yes to the recording is asked for: a raised hand, or a device a class learner pressed. */
  const [consentFor, setConsentFor] = useState<"hand" | HeldPress>("hand");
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
  const isClassRoom = appointmentType === "CLASS";
  const lock = useRoomLock(call, callingState, isClassRoom);
  const { locked, lockVersion, reload: reloadLock } = lock;
  const awaitingGoLive = isAwaitingHostGoLive({
    appointmentType,
    isCallLive,
    isBackstageEnabled: Boolean(settings?.backstage?.enabled),
  });

  const waitsForStart = useIsAhead(startsLiveFrom);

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

  const askForConsent = (reason: "hand" | HeldPress) => {
    setConsentFor(reason);
    setAskingConsent(true);
  };
  const needsConsent =
    recordingChoice?.notice?.required === true &&
    recordingChoice.notice.decision !== "GRANTED";

  const voice = useClassVoice({
    call,
    lock,
    hasVoice: canSendAudio && canSendVideo,
    onRaiseHand: async () => {
      void reloadLock();
      await raiseHand(
        "The host decides who speaks right now, so we asked them for you.",
      );
    },
    onConsentNeeded: (device, madeUnder) =>
      askForConsent({ device, madeUnder }),
  });
  const { isAsking } = voice;
  const lockControl = useLockControl({
    call,
    lock,
    enabled: isClassRoom && isHost,
  });
  let lockReader: LockReader = isSpeaker ? "speaker" : "learner";
  if (isHost) lockReader = "host";
  const lockNews = useLockNews({
    call,
    locked,
    // Nobody can speak before the class starts, so there is nothing to tell yet.
    isReady: isClassRoom && ownCapabilities !== undefined && !awaitingGoLive,
    reader: lockReader,
    hasVoice: canSendAudio || canSendVideo,
  });
  const { losing } = lockNews;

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
    // A learner who pressed a device themselves gets that device, and needs no telling.
    if (!granted || isAsking()) return;
    void call?.microphone.disable();
    const title = isClassRoom ? "You can speak now." : "You're on stage.";
    toast({
      title: runsTheRoom ? "You can be heard now." : title,
      description: "Turn on your microphone to speak.",
    });
  }, [
    ownCapabilities,
    canSendAudio,
    runsTheRoom,
    isClassRoom,
    isAsking,
    call,
    toast,
  ]);

  // An attendee publishes only while on stage, so losing the right means a host took them off.
  const isOnStage = isOneToMany && !isHost && (canSendAudio || canSendVideo);
  const wasOnStage = useRef(false);
  const withdrewConsent = useRef(false);
  useEffect(() => {
    withdrewConsent.current = needsConsent || recordingChoice?.saving === true;
  }, [needsConsent, recordingChoice?.saving]);
  /** A class learner is silent after a lock, their own no to the recording, or a host's choice; each needs other words. */
  const explainLostVoice = useCallback(async () => {
    if (withdrewConsent.current) return void toast(voiceLostCopy("consent"));
    if (losing.explained()) return;
    const wasLocked = losing.wasToldLocked();
    losing.begin();
    // A lock is saved before anyone is silenced, so the answer says whether it was one.
    const isLocked = await reloadLock();
    if (losing.explained() || (isLocked && !wasLocked)) return;
    losing.end();
    const why = isLocked ? "locked" : "open";
    toast(voiceLostCopy(isLocked === null ? "unknown" : why));
  }, [losing, reloadLock, toast]);
  useEffect(() => {
    if (wasOnStage.current && !isOnStage && !isSpeaker) {
      if (isClassRoom) {
        if (!isAsking()) void explainLostVoice();
      } else
        toast({
          title: "You're off the stage",
          description:
            "You can still watch. Raise your hand to ask to speak again.",
        });
    }
    wasOnStage.current = isOnStage;
  }, [isOnStage, isSpeaker, isClassRoom, isAsking, explainLostVoice, toast]);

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
        const early = beforeStart.safeParse(body);
        throw new Error(
          early.success
            ? `${body.error} You can start it from ${formatTimeOfDay(early.data.startsAt, zone)}.`
            : body.error || "Could not start the live session.",
        );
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

  const raiseHand = async (
    description = "The host can see that you'd like to speak.",
  ) => {
    if (!call) return;
    try {
      awaitingAnswer.current = true;
      await call.requestPermissions({
        permissions: [OwnCapability.SEND_AUDIO, OwnCapability.SEND_VIDEO],
      });
      setHasRaisedHand(true);
      toast({
        title: "Hand raised",
        description,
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
    if (needsConsent) return askForConsent("hand");
    await raiseHand();
  };

  /** A class learner presses their microphone or camera. */
  const askToSpeak = async (device: VoiceDevice) => {
    if (needsConsent) return askForConsent({ device, madeUnder: lockVersion });
    await voice.ask(device, lockVersion);
  };

  const allowAndContinue = async () => {
    if (!recordingChoice) {
      // The page could not read that this class may be recorded, so it has no choice to save.
      setAskingConsent(false);
      toast({
        title: "We couldn’t save your choice",
        description: "Reload this page and join again, then press once more.",
        variant: "destructive",
      });
      return;
    }
    const result = await recordingChoice.decide("GRANTED");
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
    if (consentFor === "hand") await raiseHand();
    else await voice.ask(consentFor.device, consentFor.madeUnder);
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
        const refusal = refusalReason.safeParse(body);
        if (refusal.success && refusal.data.reason === "room_changed") {
          // The request stays in the list, so the same button tries again.
          throw new Error(
            "The room was locked at the same moment. Press Let them speak once more.",
          );
        }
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

  const mayAsk = needsStageRequest && !awaitingGoLive;
  // An open class room has a microphone and a camera in place of the hand; until the lock is known, neither.
  // A hand already up stays, for its owner and for every host, until they speak or lower it, or a host answers.
  const usesHand = !isClassRoom || locked === true || hasRaisedHand;
  const usesDevices = isClassRoom && locked !== true && !lock.isWaiting;
  // The right may come before the answer; until then their buttons still belong to that request.
  const isAnswering = voice.asking.size > 0;
  // A lock voids the press a question was asked for, so the question goes with it.
  const isQuestionOpen =
    askingConsent &&
    (consentFor === "hand" || consentFor.madeUnder === lockVersion);

  return {
    awaitingGoLive,
    isGoingLive,
    goLive,
    /** The time a co-host may start from, while it is still ahead; null when they may start now. */
    startsLiveFrom: waitsForStart
      ? formatTimeOfDay(startsLiveFrom, zone)
      : null,
    /** Requests to speak that a host has not answered. */
    requests: isHost ? requests : [],
    approve: (request: PermissionRequestEvent) => answer(request, "grant"),
    decline: (request: PermissionRequestEvent) => answer(request, "revoke"),
    /** In a class learners may be speaking already, so a request to share a screen is named as one. */
    wantsToShare: (request: PermissionRequestEvent) =>
      isClassRoom && isShareRequest(request),
    needsStageRequest: mayAsk && usesHand,
    /** A class learner's own microphone and camera, before they have the right to use them. */
    ownDevices:
      (mayAsk && usesDevices) || isAnswering
        ? { asking: voice.asking, onPress: askToSpeak }
        : undefined,
    isClassRoom,
    /** Null outside a class room, and until it is known. */
    roomLocked: locked,
    lockControl: isClassRoom && isHost ? lockControl : undefined,
    lockNews: lockNews.news,
    /** Why a learner is silent, for as long as a lock keeps them so. */
    mutedText: lockNews.mutedText,
    isSpeaker,
    isOnStage,
    hasRaisedHand,
    toggleHand,
    askingConsent: isQuestionOpen,
    setAskingConsent,
    /** The device a yes would turn on, or null when it raises a hand. */
    consentDevice:
      consentFor === "hand" ? null : DEVICE_WORD[consentFor.device],
    allowAndContinue,
    savingConsent: Boolean(recordingChoice?.saving),
  };
}

export type StageState = ReturnType<typeof useStageControls>;
