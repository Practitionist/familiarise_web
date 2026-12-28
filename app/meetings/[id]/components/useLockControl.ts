"use client";

import { useEffect, useRef, useState } from "react";
import {
  type Call,
  type StreamVideoParticipant,
} from "@stream-io/video-react-sdk";

import { useToast } from "@/hooks/use-toast";
import {
  roomLockAnswerSchema,
  stageChangedEventSchema,
} from "@/lib/meetings/stage-qa";
import { VIEWER_CALL_ROLE } from "@/lib/stream/call-cid";
import { STREAM_PUBLISH_PERMISSIONS } from "@/lib/stream/video-contracts";

import { LOCK_CONFIRMED, lockTroubleTitle } from "./class-room-copy";
import { lockUrl, type RoomLock } from "./useRoomLock";

/** A lock silences every learner before it answers, so it may take a while in a full class. */
const LOCK_TIMEOUT_MS = 30_000;

interface Person {
  id: string;
  name: string;
}

const personOf = ({ userId, name }: StreamVideoParticipant): Person => ({
  id: userId,
  name: name || "A learner",
});

/** Learners who are sending sound, picture or a screen now; a person on two devices counts once. */
function speakingLearners(call: Call): Person[] {
  const speaking = call.state.participants.filter(
    (person) =>
      person.roles.includes(VIEWER_CALL_ROLE) &&
      person.publishedTracks.length > 0,
  );
  return [...new Map(speaking.map((p) => [p.userId, personOf(p)])).values()];
}

/** The lock as a host or co-presenter sets it. */
export function useLockControl({
  call,
  lock,
  enabled,
}: {
  call: Call | undefined;
  lock: RoomLock;
  enabled: boolean;
}) {
  const { toast } = useToast();
  const { locked, reload, begin, settleChange } = lock;
  const [isChanging, setIsChanging] = useState(false);
  /** Who a lock would cut off, kept while the question closes. */
  const [cutOff, setCutOff] = useState<Person[]>([]);
  const [isConfirming, setIsConfirming] = useState(false);
  const [stillHeard, setStillHeard] = useState<Person[]>([]);
  /** A lock was sent and its answer lost, so nobody here knows whom it silenced. */
  const [isUnconfirmed, setIsUnconfirmed] = useState(false);
  /** Moves with every answer to this host's own press, which the room's event may not announce. */
  const [answers, setAnswers] = useState(0);
  const inFlight = useRef(false);
  /** Whose voice was settled since the last lock was sent; its answer may be older than that. */
  const settled = useRef(new Set<string>());

  // An open room has nobody to silence, and a lock another host set needs no question.
  useEffect(() => {
    if (locked === false) {
      setStillHeard([]);
      setIsUnconfirmed(false);
    }
    if (locked) setIsConfirming(false);
  }, [locked]);

  // Only losing every right, or a host's yes to being heard, settles a voice the lock did not reach.
  useEffect(() => {
    if (!call || !enabled) return;
    return call.on("custom", ({ custom }) => {
      const changed = stageChangedEventSchema.safeParse(custom);
      if (!changed.success) return;
      const { targetUserId, action, permissions = [] } = changed.data;
      const isSilent =
        action === "revoke" &&
        STREAM_PUBLISH_PERMISSIONS.every((right) =>
          permissions.includes(right),
        );
      const maySpeak = action === "grant" && permissions.includes("send-audio");
      if (!isSilent && !maySpeak) return;
      settled.current.add(targetUserId);
      setStillHeard((prev) => prev.filter(({ id }) => id !== targetUserId));
    });
  }, [call, enabled]);

  const change = async (next: boolean) => {
    if (!call || inFlight.current) return;
    inFlight.current = true;
    setIsChanging(true);
    const isRetry =
      next && locked === true && (stillHeard.length > 0 || isUnconfirmed);
    let isRefused = false;
    const names = new Map(stillHeard.map(({ id, name }) => [id, name]));
    for (const p of call.state.participants) {
      names.set(p.userId, personOf(p).name);
    }
    settled.current.clear();
    const sentAt = begin();
    try {
      const response = await fetch(lockUrl(call.id), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ locked: next }),
        signal: AbortSignal.timeout(LOCK_TIMEOUT_MS),
      });
      if (response.status === 429) {
        toast({
          title: "One moment, please",
          description:
            "The lock was pressed many times. Wait a minute, then try again.",
        });
        void reload();
        return;
      }
      isRefused = response.status >= 400 && response.status < 500;
      if (!response.ok) throw new Error(`The lock answered ${response.status}`);
      const answer = roomLockAnswerSchema.parse(await response.json());
      settleChange(answer.locked, sentAt);
      // Another host may have changed it since without the event arriving, so what is saved has the last word.
      void reload();
      setIsUnconfirmed(false);
      const unsettled = answer.stillHeard.filter(
        (id) => !settled.current.has(id),
      );
      setStillHeard(
        unsettled.map((id) => ({ id, name: names.get(id) ?? "A learner" })),
      );
      setAnswers((n) => n + 1);
      if (isRetry && unsettled.length === 0) {
        toast(LOCK_CONFIRMED);
      }
    } catch (error) {
      console.error("Error changing the room lock:", error);
      // The change may be saved although its answer was lost, so the page reads what holds.
      const isUnknown = next && !isRefused;
      if (isUnknown) setIsUnconfirmed(true);
      const isLocked = await reload();
      // The line above the picture says what a lock that was saved still leaves open.
      if (isUnknown && isLocked && !isRetry) return;
      toast({
        title: lockTroubleTitle(next, isRetry),
        description: "Check your internet connection, then try again.",
        variant: "destructive",
      });
    } finally {
      inFlight.current = false;
      setIsChanging(false);
    }
  };

  /** Locks or unlocks at once, unless a lock would cut off someone who is speaking. */
  const press = () => {
    if (!call || locked === null || inFlight.current) return;
    const speaking = locked ? [] : speakingLearners(call);
    if (speaking.length === 0) return void change(!locked);
    setCutOff(speaking);
    setIsConfirming(true);
  };

  const confirm = () => {
    setIsConfirming(false);
    void change(true);
  };

  return {
    isChanging,
    press,
    isConfirming,
    cutOff,
    confirm,
    cancel: () => setIsConfirming(false),
    stillHeard: locked === false ? [] : stillHeard,
    isUnconfirmed: isUnconfirmed && locked === true,
    /** Locks again, which silences whoever the lock has not reached and never opens the room. */
    retry: () => void change(true),
    answers,
  };
}

export type LockControl = ReturnType<typeof useLockControl>;
