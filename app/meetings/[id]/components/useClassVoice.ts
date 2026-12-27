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
import type { RoomLock } from "./useRoomLock";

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

/** What a learner pressed, and the lock version they pressed it under. */
interface Press {
  lockVersion: number;
  devices: Set<VoiceDevice>;
}

/** A class learner turning on their own microphone or camera: only what they pressed goes on, and only once Stream allows it. */
export function useClassVoice({
  call,
  lock,
  hasVoice,
  onRaiseHand,
  onConsentNeeded,
}: {
  call: Call | undefined;
  lock: Pick<RoomLock, "lockVersion" | "stands">;
  /** Stream says this person may send sound and picture. */
  hasVoice: boolean;
  onRaiseHand: () => Promise<void>;
  /** After a yes, `ask` is called again with the version the press was made under. */
  onConsentNeeded: (device: VoiceDevice, madeUnder: number) => void;
}) {
  const { toast } = useToast();
  const { lockVersion, stands } = lock;
  const [shown, setShown] = useState<Press | null>(null);
  const pending = useRef<Press | null>(null);
  const latest = useRef({ call, hasVoice });
  const waiting = useRef(new Set<() => void>());

  useEffect(() => {
    latest.current = { call, hasVoice };
    if (hasVoice) for (const arrived of waiting.current) arrived();
  }, [call, hasVoice]);
  useEffect(
    () => () => {
      latest.current = { call: undefined, hasVoice: false };
    },
    [],
  );

  /** The press that still waits for its answer, unless a lock has made it void. */
  const standing = useCallback(() => {
    const press = pending.current;
    return press && stands(press.lockVersion) ? press : null;
  }, [stands]);

  const finish = (press: Press) => {
    if (pending.current !== press) return;
    pending.current = null;
    setShown(null);
  };

  const voiceArrives = (withinMs: number) =>
    new Promise<boolean>((resolve) => {
      if (latest.current.hasVoice) return resolve(true);
      const end = (hasArrived: boolean) => {
        clearTimeout(timer);
        waiting.current.delete(arrived);
        resolve(hasArrived);
      };
      const arrived = () => end(true);
      const timer = setTimeout(() => end(false), withinMs);
      waiting.current.add(arrived);
    });

  const askAndTurnOn = async (
    room: Call,
    press: Press,
    pressed: VoiceDevice,
  ) => {
    // After a lock, a leave or a rejoin on a new call, nothing goes on behind this person's back.
    const isOver = () =>
      !stands(press.lockVersion) ||
      latest.current.call !== room ||
      room.state.callingState === CallingState.LEFT;
    const mayTurnOn = () => !isOver() && latest.current.hasVoice;
    const answer = await requestVoice(room.id);
    if (isOver()) return;
    if (answer === "raise_hand") return onRaiseHand();
    if (answer !== "granted") {
      const { refused } = answer;
      if (refused === SPEAK_REFUSALS.RECORDING_CONSENT_NEEDED) {
        onConsentNeeded(pressed, press.lockVersion);
      } else {
        toast(REFUSAL_COPY[refused]);
      }
      return;
    }
    if (!(await voiceArrives(RIGHT_ARRIVES_MS)) && !isOver()) {
      // The event that carries the right was lost, so the call is read once.
      await room.get().catch(() => undefined);
      if (!(await voiceArrives(1_000)) && !isOver()) toast(REFUSAL_COPY.failed);
    }
    if (!mayTurnOn()) return;

    const managers = { mic: room.microphone, camera: room.camera };
    for (const device of ["mic", "camera"] as const) {
      // A device left on from before the right publishes nothing, so it only looks live.
      if (managers[device].enabled) await managers[device].disable();
    }
    // The request ends here and each button works its own device again, so no later press is undone.
    finish(press);
    const turnOn = async (device: VoiceDevice) => {
      if (!mayTurnOn()) return;
      try {
        await managers[device].enable();
        if (!mayTurnOn()) await managers[device].disable();
      } catch (error) {
        console.error(`Error turning on the ${device}:`, error);
        if (mayTurnOn()) toast(deviceTrouble(device));
      }
    };
    await Promise.all([...press.devices].map(turnOn));
  };

  /** Carries out a press made under this lock version. While one is being answered, another adds its device and never asks twice. */
  const ask = async (device: VoiceDevice, madeUnder: number) => {
    if (!call || !stands(madeUnder)) return;
    const current = standing();
    if (current?.devices.has(device)) return;
    const press: Press = current ?? {
      lockVersion: madeUnder,
      devices: new Set(),
    };
    press.devices.add(device);
    setShown({ ...press, devices: new Set(press.devices) });
    if (current) return;
    pending.current = press;
    try {
      await askAndTurnOn(call, press, device);
    } finally {
      finish(press);
    }
  };

  /** True while a press of theirs is being answered. */
  const isAsking = useCallback(() => standing() !== null, [standing]);

  return {
    ask,
    /** The devices that wait for an answer. */
    asking: shown?.lockVersion === lockVersion ? shown.devices : NOBODY,
    isAsking,
  };
}
