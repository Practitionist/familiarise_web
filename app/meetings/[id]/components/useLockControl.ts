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
  const { locked, reload, beginRead, settle } = lock;
  const [isChanging, setIsChanging] = useState(false);
  /** Who a lock would cut off, kept while the question closes. */
  const [cutOff, setCutOff] = useState<Person[]>([]);
  const [isConfirming, setIsConfirming] = useState(false);
  const [stillHeard, setStillHeard] = useState<Person[]>([]);
  /** Moves with every answer to this host's own press, which the room's event may not announce. */
  const [answers, setAnswers] = useState(0);
  const inFlight = useRef(false);

  // An open room has nobody to silence, and a lock another host set needs no question.
  useEffect(() => {
    if (locked === false) setStillHeard([]);
    if (locked) setIsConfirming(false);
  }, [locked]);

  // Whoever a host has decided about since is no longer waiting to be silenced.
  useEffect(() => {
    if (!call || !enabled) return;
    return call.on("custom", ({ custom }) => {
      const changed = stageChangedEventSchema.safeParse(custom);
      if (!changed.success || changed.data.action === "lower") return;
      setStillHeard((prev) =>
        prev.filter(({ id }) => id !== changed.data.targetUserId),
      );
    });
  }, [call, enabled]);

  const change = async (next: boolean) => {
    if (!call || inFlight.current) return;
    inFlight.current = true;
    setIsChanging(true);
    const isRetry = next && stillHeard.length > 0;
    const names = new Map(stillHeard.map(({ id, name }) => [id, name]));
    for (const p of call.state.participants) {
      names.set(p.userId, personOf(p).name);
    }
    const askedAt = beginRead();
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
      if (!response.ok) throw new Error(`The lock answered ${response.status}`);
      const answer = roomLockAnswerSchema.parse(await response.json());
      settle(answer.locked, askedAt);
      setStillHeard(
        answer.stillHeard.map((id) => ({
          id,
          name: names.get(id) ?? "A learner",
        })),
      );
      setAnswers((n) => n + 1);
      if (isRetry && answer.stillHeard.length === 0) {
        toast({ title: "Every learner is muted now" });
      }
    } catch (error) {
      console.error("Error changing the room lock:", error);
      // The change may be saved although its answer was lost, so the page reads what holds.
      void reload();
      toast({
        title: next
          ? "We couldn’t finish locking the room"
          : "We couldn’t unlock the room",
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
    stillHeard,
    retry: () => void change(true),
    answers,
  };
}

export type LockControl = ReturnType<typeof useLockControl>;
