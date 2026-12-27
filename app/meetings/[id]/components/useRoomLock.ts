"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { type Call, CallingState } from "@stream-io/video-react-sdk";

import {
  roomLockChangedEventSchema,
  roomLockReadSchema,
} from "@/lib/meetings/stage-qa";

const READ_TIMEOUT_MS = 8_000;
const FIRST_RETRY_MS = 2_000;
const MAX_RETRY_MS = 30_000;

export const lockUrl = (callId: string) =>
  `/api/meetings/${encodeURIComponent(callId)}/lock`;

/** A refusal is an answer; a full limiter or a server error is worth asking again. */
const isFinal = (status: number) =>
  status >= 400 && status < 500 && status !== 429;

/**
 * Whether a class room is locked: read on joining, after every reconnect and after each of the room's
 * events, which show at once. An event, or the answer to a later question, always outranks an older read.
 */
export function useRoomLock(
  call: Call | undefined,
  callingState: CallingState | undefined,
  enabled: boolean,
) {
  const [locked, setLocked] = useState<boolean | null>(null);
  /** True for support crew, whom only a host brings on; null until it is read. */
  const [needsHost, setNeedsHost] = useState<boolean | null>(null);
  const [failedReads, setFailedReads] = useState(0);
  const [isWaiting, setIsWaiting] = useState(true);
  /** Questions asked and events heard, in order; `newest` is the latest one whose word was taken. */
  const order = useRef(0);
  const newest = useRef(0);
  const lastEvent = useRef(0);
  const known = useRef<boolean | null>(null);
  const locks = useRef(0);
  const callId = enabled ? call?.id : undefined;

  /** Moves each time the room becomes locked, so whatever was asked before a lock can tell. */
  const lockVersion = useCallback(() => locks.current, []);
  /** Starts a question or a change; its answer counts unless something newer has been learned. */
  const begin = useCallback(() => ++order.current, []);
  /** Takes in what was learned at this place in the order; returns what holds now. */
  const settle = useCallback((next: boolean, at: number) => {
    if (at < newest.current) return known.current;
    newest.current = at;
    if (next && known.current !== true) locks.current++;
    known.current = next;
    setLocked(next);
    setIsWaiting(false);
    setFailedReads(0);
    return next;
  }, []);

  /** A change this page made outranks every read begun before its answer, and gives way to an event since it was sent. */
  const settleChange = useCallback(
    (next: boolean, sentAt: number) => {
      if (lastEvent.current < sentAt) settle(next, begin());
    },
    [begin, settle],
  );

  /** Whether the room is locked once this read is answered, or null when it can't be read. */
  const reload = useCallback(async (): Promise<boolean | null> => {
    if (!callId) return null;
    const askedAt = begin();
    try {
      const response = await fetch(lockUrl(callId), {
        signal: AbortSignal.timeout(READ_TIMEOUT_MS),
      });
      if (!response.ok) {
        setIsWaiting(false);
        if (!isFinal(response.status)) setFailedReads((n) => n + 1);
        return null;
      }
      const answer = roomLockReadSchema.parse(await response.json());
      setNeedsHost(answer.needsHost);
      return settle(answer.locked, askedAt);
    } catch {
      setIsWaiting(false);
      setFailedReads((n) => n + 1);
      return null;
    }
  }, [callId, begin, settle]);

  useEffect(() => {
    if (!call || !callId) return;
    return call.on("custom", ({ custom }) => {
      const changed = roomLockChangedEventSchema.safeParse(custom);
      if (!changed.success) return;
      lastEvent.current = begin();
      settle(changed.data.locked, lastEvent.current);
      // Two hosts' events may arrive out of order, so what is saved has the last word.
      void reload();
    });
  }, [call, callId, begin, settle, reload]);

  // Whatever happened while the connection was down is read again, this person's own rights included.
  const wasJoined = useRef(false);
  useEffect(() => {
    if (!call || !callId || callingState !== CallingState.JOINED) return;
    void reload();
    if (wasJoined.current) void call.get().catch(() => undefined);
    wasJoined.current = true;
  }, [call, callId, callingState, reload]);
  useEffect(() => {
    if (!call || !callId) return;
    return call.streamClient.on("connection.changed", ({ online }) => {
      if (!online || !wasJoined.current) return;
      void reload();
      void call.get().catch(() => undefined);
    });
  }, [call, callId, reload]);

  useEffect(() => {
    if (failedReads === 0) return;
    const delay = Math.min(
      FIRST_RETRY_MS * 2 ** (failedReads - 1),
      MAX_RETRY_MS,
    );
    const timer = setTimeout(() => void reload(), delay);
    return () => clearTimeout(timer);
  }, [failedReads, reload]);

  return {
    locked,
    needsHost,
    lockVersion,
    /** True until the first read is answered or fails. */
    isWaiting,
    reload,
    begin,
    settleChange,
  };
}

export type RoomLock = ReturnType<typeof useRoomLock>;
