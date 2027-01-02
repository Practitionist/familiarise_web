"use client";

import Link from "next/link";
import { useRef, useState } from "react";
import { Loader2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import { toast } from "@/components/ui/use-toast";
import { AllocationService } from "@/lib/scheduling/allocationService";
import { autoScheduleOutcome } from "@/lib/scheduling/allocationMessages";
import type { PartialAllocationOffer } from "@/hooks/scheduling/useScheduling";
import {
  mentorshipCycleHeading,
  type MentorshipEntitlement,
} from "@/lib/booking/entitlement";
import { canonicalZone } from "@/lib/time/viewer-zone";
import { PartialOfferDialog } from "./PartialOfferDialog";

/** What the next run places: the released sessions, else the open plan week's. */
function sessionsToPlace(entitlement: MentorshipEntitlement): number {
  return entitlement.rescheduling || entitlement.cycle.nextBatch;
}

/**
 * The phone's allocation door: the server places this booking's open sessions
 * in the expert's published hours (the same auto mode as the desktop
 * button), so a reminder tapped on a phone is not a dead end. When only some of
 * them fit it asks before placing any, as the grid does.
 */
export function MobileAutoSchedule({
  eventType,
  eventId,
  expertId,
  zone,
  entitlement,
  initialAllocation,
  topUp,
  releasing = false,
  onDone,
}: Readonly<{
  eventType: "consultation" | "mentorship";
  eventId: string;
  expertId: string;
  /** The zone the dates are written in, the same as the grid's. */
  zone: string;
  /** A mentorship's counter: which plan week is placed, and how many sessions. */
  entitlement?: MentorshipEntitlement;
  initialAllocation?: boolean;
  /** The plan already holds sessions: append the open week, never re-plan. */
  topUp?: boolean;
  /** Released sessions get new times all together, so part of them is never offered. */
  releasing?: boolean;
  onDone: () => void;
}>) {
  const [busy, setBusy] = useState(false);
  const toPlace = entitlement ? sessionsToPlace(entitlement) : null;
  const autoLabel = toPlace
    ? `Auto-schedule ${toPlace} session${toPlace === 1 ? "" : "s"}`
    : "Auto-schedule";
  const [refusal, setRefusal] = useState<string | null>(null);
  const [offer, setOffer] = useState<PartialAllocationOffer | null>(null);
  const [nothingFits, setNothingFits] = useState(false);
  // One key per attempt: a double tap replays the first batch.
  const attemptKeyRef = useRef<string | null>(null);

  const run = async (allowPartial = false) => {
    setBusy(true);
    setRefusal(null);
    setNothingFits(false);
    // Random v4, not newId(): an idempotency key.
    attemptKeyRef.current ??= globalThis.crypto.randomUUID();
    try {
      const response = await AllocationService.allocateSlots(
        eventType,
        eventId,
        [],
        {
          isAuto: true,
          idempotencyKey: attemptKeyRef.current,
          initialAllocation,
          topUp,
          allowPartial: allowPartial || undefined,
        },
      );
      // Only a success or a 4xx refusal is definite and spends the key; a
      // 5xx or an unreadable 2xx may have committed, so a retry replays it.
      const status = response.httpStatus ?? 500;
      if (response.success || (status >= 400 && status < 500)) {
        attemptKeyRef.current = null;
      }
      if (!response.success) {
        const placeableSessions = response.placeableSessions ?? 0;
        const requiredSessions = response.requiredSessions ?? 0;
        const short = response.errorCode === "SLOT_SHORTAGE";
        if (
          short &&
          eventType === "mentorship" &&
          !allowPartial &&
          !releasing &&
          placeableSessions > 0 &&
          requiredSessions > placeableSessions
        ) {
          setOffer({ placeableSessions, requiredSessions, mode: "auto" });
          return;
        }
        setOffer(null);
        setNothingFits(short);
        setRefusal(
          response.error ??
            "We couldn't place the times just now. Try again, or pick them on a computer.",
        );
        return;
      }
      setOffer(null);
      toast(autoScheduleOutcome(eventType, response, entitlement?.total));
      onDone();
    } catch {
      setOffer(null);
      setRefusal(
        "We couldn't reach the server. Check your connection and try again.",
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex w-full max-w-xs flex-col items-center gap-2">
      {entitlement && (
        <div className="space-y-1 text-sm">
          <p className="font-medium text-foreground">
            {mentorshipCycleHeading(entitlement, { zone })}
          </p>
          <p className="text-xs text-muted-foreground">
            Dates are in {canonicalZone(zone)}.
          </p>
        </div>
      )}
      {toPlace !== 0 && (
        <>
          <Button
            className="min-h-11 w-full"
            disabled={busy}
            onClick={() => void run()}
          >
            {busy ? (
              <>
                <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden />
                Scheduling…
              </>
            ) : (
              autoLabel
            )}
          </Button>
          <p className="text-xs text-muted-foreground">
            We pick free times in your published hours and tell your client.
          </p>
        </>
      )}
      {refusal ? (
        <p role="alert" className="text-xs text-red-700 dark:text-red-400">
          {refusal}
        </p>
      ) : null}
      {nothingFits && (
        <Link
          href={`/dashboard/expert/${encodeURIComponent(expertId)}/availability`}
          className="inline-flex min-h-11 items-center text-sm font-medium underline underline-offset-4"
        >
          Edit my hours
        </Link>
      )}
      <PartialOfferDialog
        offer={offer}
        eventType={eventType}
        zone={zone}
        busy={busy}
        onDismiss={() => setOffer(null)}
        onConfirm={() => void run(true)}
      />
    </div>
  );
}
