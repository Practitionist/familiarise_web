"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { Call } from "@stream-io/video-react-sdk";

import { type LockReader, lockNewsText } from "./class-room-copy";

/** How long the news of a lock goes before every other line. */
export const LOCK_NEWS_MS = 10_000;

/** Tells everyone in a class room how it is when they arrive, and when it is locked or opened. */
export function useLockNews({
  call,
  locked,
  isReady,
  reader,
  hasVoice,
}: {
  call: Call | undefined;
  locked: boolean | null;
  isReady: boolean;
  reader: LockReader;
  hasVoice: boolean;
}) {
  const [isNew, setIsNew] = useState(false);
  /** What was told last; null until the first telling. */
  const [told, setTold] = useState<boolean | null>(null);
  const [mutedByLock, setMutedByLock] = useState(false);
  const muted = useRef(false);
  const heard = useRef(false);
  /** A voice was just lost, and nobody knows yet whether a lock took it. */
  const pending = useRef(false);
  const lastTold = useRef<boolean | null>(null);

  useEffect(() => {
    if (locked === null || !isReady || lastTold.current === locked) return;
    const isChange = lastTold.current !== null;
    lastTold.current = locked;
    const mutes =
      isChange &&
      locked &&
      reader === "learner" &&
      (heard.current || pending.current);
    muted.current = mutes;
    pending.current = false;
    setMutedByLock(mutes);
    setTold(locked);
    setIsNew(true);
    if (!mutes) return;
    // Stream takes the right away too; this end stops at once and does not wait for it.
    for (const device of [call?.microphone, call?.camera, call?.screenShare]) {
      void device?.disable().catch(() => undefined);
    }
  }, [call, locked, isReady, reader]);

  // After the telling, so a lock and the loss it caused arriving together still count as one.
  useEffect(() => {
    if (hasVoice && !heard.current) {
      muted.current = false;
      pending.current = false;
      setMutedByLock(false);
    }
    heard.current = hasVoice;
  }, [hasVoice]);

  useEffect(() => {
    if (!isNew) return;
    const timer = setTimeout(() => setIsNew(false), LOCK_NEWS_MS);
    return () => clearTimeout(timer);
  }, [isNew, told]);

  /** Lets the loss of a voice be blamed on the lock that caused it, whichever of the two arrives first. */
  const losing = useMemo(
    () => ({
      explained: () => muted.current,
      wasToldLocked: () => lastTold.current === true,
      begin: () => {
        pending.current = true;
      },
      end: () => {
        pending.current = false;
      },
    }),
    [],
  );

  // A learner who can speak already has no use for being told how to.
  const canSpeak = reader === "learner" && hasVoice && !mutedByLock;
  const isTelling = isNew && told !== null && !canSpeak;
  return {
    news: isTelling ? lockNewsText(told, reader, mutedByLock) : null,
    /** Why a learner is silent, for as long as a lock keeps them so. */
    mutedText:
      mutedByLock && !hasVoice ? lockNewsText(true, reader, true) : null,
    losing,
  };
}
