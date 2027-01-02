import { useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";

import type { DayListPick } from "@/lib/scheduling/day-list";
import {
  AllocationService,
  type AllocationCallOptions,
  type AllocationResponse,
} from "@/lib/scheduling/allocationService";
import { atomsOf } from "@/lib/scheduling/session-atoms";
import { invalidateAvailability } from "@/lib/scheduling/use-availability-window";

type EventType = "consultation" | "mentorship" | "webinar" | "class";

/**
 * Saves times picked by hand on a narrow screen. The times someone else took come back
 * as `keep`, so only those leave the picks, and the refusal is the server's own sentence.
 */
export function useHandPickedSave({
  eventType,
  eventId,
  expertId,
  zone,
}: Readonly<{
  eventType: EventType;
  eventId: string;
  expertId: string;
  zone: string;
}>) {
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  // One key per attempt: a retry after a lost answer replays the first save.
  const attemptKeyRef = useRef<string | null>(null);

  /** The picks changed, so the next save is a new attempt. */
  const picksChanged = () => {
    attemptKeyRef.current = null;
    setRefusal(null);
  };

  const save = async <P extends DayListPick>(
    picks: readonly P[],
    options: Omit<AllocationCallOptions, "idempotencyKey" | "displayZone"> = {},
  ): Promise<{ response: AllocationResponse | null; keep: P[] }> => {
    setBusy(true);
    setRefusal(null);
    // Random v4, not newId(): an idempotency key.
    attemptKeyRef.current ??= globalThis.crypto.randomUUID();
    const response = await AllocationService.allocateSlots(
      eventType,
      eventId,
      atomsOf(picks).map((atom) => ({
        startTime: new Date(atom.startsAt),
        endTime: new Date(atom.endsAt),
        isAvailable: true,
        isBooked: false,
      })),
      { ...options, idempotencyKey: attemptKeyRef.current, displayZone: zone },
    ).catch(() => null);
    setBusy(false);
    if (response?.success) {
      attemptKeyRef.current = null;
      return { response, keep: [...picks] };
    }
    // Only a refusal is definite; a fault may have saved, so its retry replays the key.
    const status = response?.httpStatus ?? 500;
    if (status >= 400 && status < 500) attemptKeyRef.current = null;
    setRefusal(
      response?.error ??
        "We couldn't reach the server. Check your connection and try again.",
    );
    void invalidateAvailability(queryClient, expertId);
    const taken = new Set(
      response?.takenSlotStarts?.map((start) => Date.parse(start)),
    );
    return {
      response,
      keep: picks.filter(
        (pick) =>
          !atomsOf([pick]).some((atom) => taken.has(Date.parse(atom.startsAt))),
      ),
    };
  };

  return { busy, refusal, picksChanged, save };
}
