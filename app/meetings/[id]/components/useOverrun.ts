"use client";

import { useEffect, useState } from "react";
import { useCallStateHooks } from "@stream-io/video-react-sdk";
import {
  CALL_DURATION_GRACE_MS,
  MIN_CALL_DURATION_MS,
} from "@/lib/meetings/duration-cap";
import { useToast } from "@/hooks/use-toast";

const ENDING_SOON_THRESHOLD_MS = 5 * 60 * 1000;
const CAP_IMMINENT_THRESHOLD_MS = 2 * 60 * 1000;
const MAX_TIMEOUT_DELAY_MS = 2_147_483_647;
const useDefaultCallSession = () => undefined;

const minutes = (n: number) => `${n} ${n === 1 ? "minute" : "minutes"}`;

export type OverrunBannerPhase =
  "hidden" | "ending-soon" | "overrun-grace" | "cap-imminent";

export interface OverrunBannerState {
  phase: OverrunBannerPhase;
  label: string | null;
  untilEndMs: number | null;
  untilCapMs: number | null;
}

function resolveCapEndsAtMs(args: {
  startsAt: Date | null;
  endsAt: Date;
  baseEndsAt?: Date | null;
  extendedSeconds: number;
  timerEndsAt?: Date | string | null;
}): number {
  if (args.timerEndsAt) {
    const parsed =
      args.timerEndsAt instanceof Date
        ? args.timerEndsAt.getTime()
        : new Date(args.timerEndsAt).getTime();
    if (!Number.isNaN(parsed)) {
      return parsed;
    }
  }
  const unextendedEndsAt = args.baseEndsAt ?? args.endsAt;
  if (args.startsAt) {
    const bookedMs = Math.max(
      unextendedEndsAt.getTime() - args.startsAt.getTime(),
      MIN_CALL_DURATION_MS,
    );
    return (
      args.startsAt.getTime() +
      bookedMs +
      CALL_DURATION_GRACE_MS +
      args.extendedSeconds * 1000
    );
  }
  return (
    unextendedEndsAt.getTime() +
    CALL_DURATION_GRACE_MS +
    args.extendedSeconds * 1000
  );
}

/** Pure calculation of the non-intrusive countdown banner state at T-5m, T+0, and Cap-2m. */
export function computeOverrunBannerState(args: {
  startsAt: Date | null;
  endsAt: Date | null;
  baseEndsAt?: Date | null;
  extendedSeconds?: number;
  timerEndsAt?: Date | string | null;
  now: Date;
}): OverrunBannerState {
  const {
    startsAt,
    endsAt,
    baseEndsAt,
    extendedSeconds = 0,
    timerEndsAt,
    now,
  } = args;
  if (!endsAt) {
    return {
      phase: "hidden",
      label: null,
      untilEndMs: null,
      untilCapMs: null,
    };
  }

  const nowMs = now.getTime();
  const endsAtMs = endsAt.getTime();
  const capEndsAtMs = resolveCapEndsAtMs({
    startsAt,
    endsAt,
    baseEndsAt,
    extendedSeconds,
    timerEndsAt,
  });
  const untilEndMs = endsAtMs - nowMs;
  const untilCapMs = capEndsAtMs - nowMs;

  if (untilEndMs > ENDING_SOON_THRESHOLD_MS) {
    return {
      phase: "hidden",
      label: null,
      untilEndMs,
      untilCapMs,
    };
  }

  if (untilEndMs > 0) {
    const minsLeft = Math.max(1, Math.ceil(untilEndMs / 60_000));
    return {
      phase: "ending-soon",
      label: `${minutes(minsLeft)} left.`,
      untilEndMs,
      untilCapMs,
    };
  }

  if (untilCapMs <= CAP_IMMINENT_THRESHOLD_MS) {
    const minsToClose = Math.max(
      1,
      Math.ceil(Math.max(0, untilCapMs) / 60_000),
    );
    return {
      phase: "cap-imminent",
      label: `The room closes in ${minutes(minsToClose)}. Say goodbye, or save what you need.`,
      untilEndMs,
      untilCapMs,
    };
  }

  const graceMinsTotal = Math.max(
    1,
    Math.round((capEndsAtMs - endsAtMs) / 60_000),
  );
  return {
    phase: "overrun-grace",
    label: `You’re over time. The room stays open for up to ${minutes(graceMinsTotal)} after the end.`,
    untilEndMs,
    untilCapMs,
  };
}

interface OverrunArgs {
  callId: string | null;
  startsAt: Date | null;
  endsAt: Date | null;
  baseEndsAt?: Date | null;
  extendedSeconds?: number;
  extensionsUsed?: number;
}

/**
 * The time warning near and past the booked end, and the host's one free extension.
 * It ticks once a second only while there is something to say, so keep it in a leaf.
 */
export function useOverrun({
  callId,
  startsAt,
  endsAt,
  baseEndsAt = null,
  extendedSeconds = 0,
  extensionsUsed = 0,
}: Readonly<OverrunArgs>) {
  const { toast } = useToast();
  const hooks = useCallStateHooks();
  const useCallSession = hooks.useCallSession ?? useDefaultCallSession;
  const session = useCallSession();
  const [now, setNow] = useState(() => new Date());
  const [localExtendedSeconds, setLocalExtendedSeconds] = useState(0);
  const [alreadyExtended, setAlreadyExtended] = useState(false);
  const [isExtending, setIsExtending] = useState(false);
  const [hasConflictingNextBooking, setHasConflictingNextBooking] =
    useState(false);

  const totalExtendedSeconds = Math.max(extendedSeconds, localExtendedSeconds);
  const isAlreadyExtended =
    alreadyExtended || extensionsUsed >= 1 || totalExtendedSeconds > 0;
  const banner = computeOverrunBannerState({
    startsAt,
    endsAt,
    baseEndsAt,
    extendedSeconds: totalExtendedSeconds,
    timerEndsAt: localExtendedSeconds > 0 ? null : session?.timer_ends_at,
    now,
  });

  useEffect(() => {
    if (!endsAt) return;
    if (banner.phase === "hidden") {
      const delayMs = Math.min(
        Math.max(0, endsAt.getTime() - Date.now() - ENDING_SOON_THRESHOLD_MS) +
          50,
        MAX_TIMEOUT_DELAY_MS,
      );
      const timeoutId = setTimeout(() => setNow(new Date()), delayMs);
      return () => clearTimeout(timeoutId);
    }
    const intervalId = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(intervalId);
  }, [endsAt, banner.phase]);

  const extend = async () => {
    if (
      !callId ||
      isExtending ||
      hasConflictingNextBooking ||
      isAlreadyExtended
    )
      return;
    setIsExtending(true);
    try {
      const response = await fetch(
        `/api/meetings/${encodeURIComponent(callId)}/extend`,
        { method: "POST" },
      );
      const data = await response.json().catch(() => ({}));

      if (response.status === 409 && data.alreadyExtended) {
        setAlreadyExtended(true);
        toast({
          title: "Extension already used",
          description:
            data.error ||
            "The free 15 minutes have already been used for this session.",
          variant: "destructive",
        });
        return;
      }

      if (response.status === 409 && data.hasConflictingNextBooking) {
        setHasConflictingNextBooking(true);
        toast({
          title: "Cannot extend session",
          description:
            data.error || "Another confirmed session starts within 15 minutes.",
          variant: "destructive",
        });
        return;
      }

      if (!response.ok) {
        throw new Error(data.error || "Could not extend session.");
      }

      const added =
        typeof data.addedSeconds === "number" ? data.addedSeconds : 900;
      setAlreadyExtended(true);
      setLocalExtendedSeconds(
        (prev) => Math.max(prev, totalExtendedSeconds) + added,
      );
      toast({
        title: "15 minutes added",
        description: "This can be done once in a session.",
      });
    } catch (error) {
      toast({
        title: "Extension failed",
        description:
          error instanceof Error ? error.message : "Please try again.",
        variant: "destructive",
      });
    } finally {
      setIsExtending(false);
    }
  };

  return {
    phase: banner.phase,
    label: banner.label,
    isExtended: isAlreadyExtended,
    isExtending,
    canExtend:
      Boolean(callId) && !isAlreadyExtended && !hasConflictingNextBooking,
    extend,
  };
}
