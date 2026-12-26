"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { type Call, CallingState } from "@stream-io/video-react-sdk";

import {
  roomLockChangedEventSchema,
  roomLockSchema,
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
 * events, which show at once. An event, or an answer to a later question, always outranks an older read.
 */
export function useRoomLock(
  call: Call | undefined,
  callingState: CallingState | undefined,
  enabled: boolean,
) {
  const [locked, setLocked] = useState<boolean | null>(null);
  const [failedReads, setFailedReads] = useState(0);
  const [isWaiting, setIsWaiting] = useState(true);
  const version = useRef(0);
  const callId = enabled ? call?.id : undefined;

  /** Starts a question; its answer counts only while nothing newer has been learned. */
  const beginRead = useCallback(() => ++version.current, []);
  const settle = useCallback((next: boolean, readAt?: number) => {
    if (readAt !== undefined && readAt !== version.current) return;
    version.current++;
    setLocked(next);
    setIsWaiting(false);
    setFailedReads(0);
  }, []);

  const reload = useCallback(async (): Promise<boolean | null> => {
    if (!callId) return null;
    const readAt = beginRead();
    try {
      const response = await fetch(lockUrl(callId), {
        signal: AbortSignal.timeout(READ_TIMEOUT_MS),
      });
      if (!response.ok) {
        setIsWaiting(false);
        if (!isFinal(response.status)) setFailedReads((n) => n + 1);
        return null;
      }
      const answer = roomLockSchema.parse(await response.json());
      settle(answer.locked, readAt);
      return answer.locked;
    } catch {
      setIsWaiting(false);
      setFailedReads((n) => n + 1);
      return null;
    }
  }, [callId, beginRead, settle]);

  useEffect(() => {
    if (!call || !callId) return;
    return call.on("custom", ({ custom }) => {
      const changed = roomLockChangedEventSchema.safeParse(custom);
      if (!changed.success) return;
      settle(changed.data.locked);
      // Two hosts' events may arrive out of order, so what is saved has the last word.
      void reload();
    });
  }, [call, callId, settle, reload]);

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
    /** True until the first read is answered or fails. */
    isWaiting,
    reload,
    beginRead,
    settle,
  };
}

export type RoomLock = ReturnType<typeof useRoomLock>;
