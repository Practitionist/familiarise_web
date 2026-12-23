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
import type { PartialAllocationOffer } from "@/hooks/scheduling/useScheduling";

/**
 * "Only N of M sessions fit": asked before part of a booking is placed, on the
 * grid and on a phone alike. Nothing is written until it is agreed.
 */
export function PartialOfferDialog({
  offer: openOffer,
  eventType,
  busy,
  onDismiss,
  onConfirm,
}: Readonly<{
  /** Null while there is nothing to ask. */
  offer: PartialAllocationOffer | null;
  eventType: "consultation" | "subscription" | "webinar" | "class";
  busy: boolean;
  onDismiss: () => void;
  onConfirm: (offer: PartialAllocationOffer) => void;
}>) {
  // The dialog animates out after the offer clears; keep the last one for its
  // text without writing a ref during render.
  const [shownOffer, setShownOffer] = useState(openOffer);
  useEffect(() => {
    if (openOffer) setShownOffer(openOffer);
  }, [openOffer]);
  const offer = openOffer ?? shownOffer;
  const fits = offer?.placeableSessions ?? 0;
  const required = offer?.requiredSessions ?? 0;
  const shortfall = required - fits;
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
                Schedule {fits} now and add the other {shortfall} later with Set
                times. The class cannot be sold until every session is
                scheduled.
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
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>Not now</AlertDialogCancel>
          <AlertDialogAction
            disabled={busy}
            onClick={(event) => {
              // Stays under the caller's control so the retry reports into it.
              event.preventDefault();
              if (offer) onConfirm(offer);
            }}
          >
            Schedule {fits} now
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
