"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { type Call, CallingState } from "@stream-io/video-react-sdk";
import { z } from "zod";

import { useToast } from "@/hooks/use-toast";
import { SPEAK_REFUSALS, speakAnswerSchema } from "@/lib/meetings/stage-qa";

import {
  deviceTrouble,
  REFUSAL_COPY,
  type SpeakRefusal,
  type VoiceDevice,
} from "./class-room-copy";

const SPEAK_TIMEOUT_MS = 15_000;
/** How long Stream's own word of the new right may follow our server's answer. */
const RIGHT_ARRIVES_MS = 5_000;

const NOBODY: ReadonlySet<VoiceDevice> = new Set();

const refusalSchema = z.object({
  reason: z.nativeEnum(SPEAK_REFUSALS),
});
const endedSchema = z.object({ code: z.literal("SESSION_ENDED") });

type Answer = "granted" | "raise_hand" | { refused: SpeakRefusal };

/** Asks our server whether this learner may be heard now. */
async function requestVoice(callId: string): Promise<Answer> {
  try {
    const response = await fetch(
      `/api/meetings/${encodeURIComponent(callId)}/speak`,
      { method: "POST", signal: AbortSignal.timeout(SPEAK_TIMEOUT_MS) },
    );
    const body: unknown = await response.json().catch(() => null);
    if (response.ok) return speakAnswerSchema.parse(body).outcome;
    if (response.status === 429) return { refused: "busy" };
    const refusal = refusalSchema.safeParse(body);
    if (refusal.success) return { refused: refusal.data.reason };
    if (endedSchema.safeParse(body).success) {
      return { refused: SPEAK_REFUSALS.NOT_LIVE };
    }
    return {
      refused: response.status === 403 ? SPEAK_REFUSALS.ACCESS_ENDED : "failed",
    };
  } catch {
    return { refused: "failed" };
  }
}

/** A class learner turning on their own microphone or camera: only what they pressed goes on, and only once Stream allows it. */
export function useClassVoice({
  call,
  hasVoice,
  onRaiseHand,
  onConsentNeeded,
}: {
  call: Call | undefined;
  /** Stream says this person may send sound and picture. */
  hasVoice: boolean;
  onRaiseHand: () => Promise<void>;
  onConsentNeeded: (device: VoiceDevice) => void;
}) {
  const { toast } = useToast();
  const [asking, setAsking] = useState(NOBODY);
  const wanted = useRef(new Set<VoiceDevice>());
  const latest = useRef({ call, hasVoice });
  const waiting = useRef<(() => void)[]>([]);

  useEffect(() => {
    latest.current = { call, hasVoice };
    if (hasVoice) for (const arrived of waiting.current.splice(0)) arrived();
  }, [call, hasVoice]);
  useEffect(
    () => () => {
      latest.current = { call: undefined, hasVoice: false };
    },
    [],
  );

  const voiceArrives = (withinMs: number) =>
    new Promise<boolean>((resolve) => {
      if (latest.current.hasVoice) return resolve(true);
      const timer = setTimeout(() => resolve(false), withinMs);
      waiting.current.push(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });

  const askAndTurnOn = async (room: Call, pressed: VoiceDevice) => {
    // Someone who has left, or rejoined on a new call, never has a device turned on behind their back.
    const isGone = () =>
      latest.current.call !== room ||
      room.state.callingState === CallingState.LEFT;
    const answer = await requestVoice(room.id);
    if (isGone()) return;
    if (answer === "raise_hand") return onRaiseHand();
    if (answer !== "granted") {
      const { refused } = answer;
      if (refused === SPEAK_REFUSALS.RECORDING_CONSENT_NEEDED) {
        onConsentNeeded(pressed);
      } else {
        toast(REFUSAL_COPY[refused]);
      }
      return;
    }
    if (!(await voiceArrives(RIGHT_ARRIVES_MS)) && !isGone()) {
      // The event that carries the right was lost, so the call is read once.
      await room.get().catch(() => undefined);
      if (!(await voiceArrives(1_000)) && !isGone()) toast(REFUSAL_COPY.failed);
    }
    if (isGone() || !latest.current.hasVoice) return;

    const managers = { mic: room.microphone, camera: room.camera };
    for (const device of ["mic", "camera"] as const) {
      // A device left on from before the right publishes nothing, so it only looks live.
      if (managers[device].enabled) await managers[device].disable();
    }
    for (const device of wanted.current) {
      try {
        await managers[device].enable();
        if (isGone() || !latest.current.hasVoice) {
          await managers[device].disable();
        }
      } catch (error) {
        console.error(`Error turning on the ${device}:`, error);
        if (latest.current.hasVoice) toast(deviceTrouble(device));
      }
    }
  };

  /** A repeat press while one is being answered adds the other device, and never asks twice. */
  const ask = async (device: VoiceDevice) => {
    if (!call || wanted.current.has(device)) return;
    const isFirst = wanted.current.size === 0;
    wanted.current.add(device);
    setAsking(new Set(wanted.current));
    if (!isFirst) return;
    try {
      await askAndTurnOn(call, device);
    } finally {
      wanted.current.clear();
      setAsking(NOBODY);
    }
  };

  /** True while a press of theirs is being answered. */
  const isAsking = useCallback(() => wanted.current.size > 0, []);

  return { ask, asking, isAsking };
}
