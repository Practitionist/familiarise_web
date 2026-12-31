"use client";

import { useMutation } from "@tanstack/react-query";

import { Button } from "@/components/ui/button";
import { toast } from "@/components/ui/use-toast";
import { minSeatsAnswerBy } from "@/lib/booking/min-seats-rules";
import { requireJsonResponse } from "@/lib/fetch-helpers";
import { useZonedFormat } from "@/lib/time/zoned-format";

export interface MinSeatsDecision {
  minSeats: number;
  firstStart: Date;
}

type AskedEvent = {
  status: string;
  minSeatsAskedFor?: string | Date | null;
  minSeatsConfirmedAt?: string | Date | null;
};

/** The open question on an event, or null when its host has nothing to decide. */
export function minSeatsDecisionOf(
  event: AskedEvent | null | undefined,
  minSeats: number | null | undefined,
  now: Date,
): MinSeatsDecision | null {
  if (!event?.minSeatsAskedFor || event.minSeatsConfirmedAt || !minSeats)
    return null;
  const firstStart = new Date(event.minSeatsAskedFor);
  return event.status === "SCHEDULED" && firstStart > now
    ? { minSeats, firstStart }
    : null;
}

/** Asks the host whether an event below their minimum runs; Move and Cancel stay in the page's own actions. */
export function MinSeatsCallout({
  appointmentId,
  decision,
  onDecided,
}: Readonly<{
  appointmentId: string;
  decision: MinSeatsDecision;
  onDecided: () => void;
}>) {
  const format = useZonedFormat();
  const runAnyway = useMutation({
    mutationFn: async () =>
      requireJsonResponse(
        await fetch(`/api/appointments/${appointmentId}/run-anyway`, {
          method: "POST",
        }),
        "Couldn't save your decision. Try again in a moment.",
      ),
    onSuccess: () => toast({ title: "It will run as planned" }),
    onError: (error: Error) =>
      toast({ title: error.message, variant: "destructive" }),
    onSettled: onDecided,
  });
  const by = format(minSeatsAnswerBy(decision.firstStart), "EEE d MMM, h:mm a");
  return (
    <section
      aria-label="Fewer people than your minimum"
      className="rounded-2xl border border-amber-200 bg-amber-50 p-4 dark:border-amber-900/40 dark:bg-amber-900/20 sm:p-5"
    >
      <p className="font-medium text-foreground">
        Fewer than {decision.minSeats} people have joined
      </p>
      <p className="mt-1 text-sm text-muted-foreground">
        Run it anyway, move it or cancel it by {by}. If it is still short then,
        we&apos;ll cancel it and refund everyone in full.
      </p>
      <Button
        type="button"
        className="mt-3 min-h-10"
        disabled={runAnyway.isPending}
        onClick={() => runAnyway.mutate()}
      >
        {runAnyway.isPending ? "Saving…" : "Run it anyway"}
      </Button>
    </section>
  );
}
