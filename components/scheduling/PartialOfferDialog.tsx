"use client";

import { useEffect, useState } from "react";

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { MissingDates } from "@/components/scheduling/MissingDates";
import type { PartialAllocationOffer } from "@/hooks/scheduling/useScheduling";

/**
 * "Only N of M sessions fit": asked before part of a booking is placed, on the
 * grid and on a phone alike. Nothing is written until it is agreed.
 */
export function PartialOfferDialog({
  offer: openOffer,
  eventType,
  zone,
  busy,
  onDismiss,
  onConfirm,
}: Readonly<{
  /** Null while there is nothing to ask. */
  offer: PartialAllocationOffer | null;
  eventType: "consultation" | "mentorship" | "webinar" | "class";
  /** The zone the other times are written in. */
  zone: string;
  busy: boolean;
  onDismiss: () => void;
  /** `otherTimes` are the starts taken in place of dates without one. */
  onConfirm: (
    offer: PartialAllocationOffer,
    otherTimes: readonly string[],
  ) => void;
}>) {
  // The dialog animates out after the offer clears; keep the last one for its
  // text without writing a ref during render.
  const [shownOffer, setShownOffer] = useState(openOffer);
  const [chosen, setChosen] = useState<ReadonlyMap<string, string>>(new Map());
  useEffect(() => {
    if (!openOffer) return;
    setShownOffer(openOffer);
    setChosen(new Map());
  }, [openOffer]);
  const offer = openOffer ?? shownOffer;
  const fits = offer?.placeableSessions ?? 0;
  const required = offer?.requiredSessions ?? 0;
  const missingDates = offer?.shortPlan?.missingDates ?? [];
  const choose = (date: string, start: string | null) =>
    setChosen((all) => {
      const next = new Map(all);
      if (start) next.set(date, start);
      else next.delete(date);
      return next;
    });
  const toSchedule = fits + chosen.size;
  const shortfall = required - toSchedule;
  return (
    <AlertDialog
      open={!!openOffer}
      onOpenChange={(open) => {
        if (!open) onDismiss();
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            Only {fits} of {required} sessions fit
          </AlertDialogTitle>
          <AlertDialogDescription>
            {eventType === "class" ? (
              <>
                {offer?.mode === "manual"
                  ? `You picked times for ${fits} of the ${required} sessions still to schedule.`
                  : offer?.reason}{" "}
                {shortfall > 0
                  ? `Schedule ${toSchedule} now and add the other ${shortfall} later with Set times. The class cannot be sold until every session is scheduled.`
                  : "Every session now has a time."}
              </>
            ) : (
              <>
                {offer?.mode === "manual"
                  ? "You picked times for "
                  : "Your published availability in this period can hold "}
                {fits} session
                {fits === 1 ? "" : "s"}. Schedule those now and leave the
                remaining {shortfall} pending? The client is told how many are
                booked, and you can schedule the rest later.
              </>
            )}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {missingDates.length > 0 && (
          <MissingDates
            dates={missingDates}
            placedStarts={offer?.shortPlan?.placedStarts ?? []}
            zone={zone}
            chosen={chosen}
            onChoose={choose}
            busy={busy}
          />
        )}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>Not now</AlertDialogCancel>
          <AlertDialogAction
            disabled={busy}
            onClick={(event) => {
              // Stays under the caller's control so the retry reports into it.
              event.preventDefault();
              if (offer) onConfirm(offer, [...chosen.values()]);
            }}
          >
            Schedule {toSchedule} now
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
