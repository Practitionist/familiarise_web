"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { TrendingUp, X } from "lucide-react";
import { z } from "zod";

import { Button } from "@/components/ui/button";
import { useNowTick } from "@/hooks/use-now-tick";
import {
  demandSignals,
  dismissalHolds,
  type DemandSignal,
} from "@/lib/booking/demand-signals";
import { useZonedFormat } from "@/lib/time/zoned-format";
import type { ExpertDemand } from "@/schemas/expert-demand";

import {
  expertDemandQueryKey,
  useExpertDemand,
} from "../settings/use-expert-demand";
import { useSaveBookingRequestSettings } from "../settings/use-save-booking-request-settings";

const dismissalSchema = z.object({
  at: z.number(),
  signals: z.array(
    z.enum([
      "SESSIONS_SHORT",
      "OPEN_REQUESTS",
      "REQUEST_EXPIRING",
      "PLANS_UNPLACED",
      "WEEKS_FULL",
      "LEARNERS_WAITING",
    ]),
  ),
});
type Dismissal = z.infer<typeof dismissalSchema>;

const dismissKey = (consultantId: string) =>
  `fw:demand-dismissed:${consultantId}`;

function readDismissal(consultantId: string): Dismissal | null {
  try {
    const raw = window.localStorage.getItem(dismissKey(consultantId));
    const parsed = dismissalSchema.safeParse(raw ? JSON.parse(raw) : null);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** One plain sentence per signal that fired. */
function signalLines(
  d: ExpertDemand,
  signals: readonly DemandSignal[],
  format: (date: Date, pattern: string) => string,
  now: Date,
): string[] {
  const when = (iso: string | null) =>
    iso ? format(new Date(iso), "EEE d MMM, h:mm a") : "";
  const plural = (n: number, one: string, many: string) =>
    `${n} ${n === 1 ? one : many}`;
  return signals.map((s) => {
    switch (s) {
      case "SESSIONS_SHORT":
        return `${plural(d.owedSessions, "paid mentorship session needs", "paid mentorship sessions need")} a time in the coming weeks, but only ${plural(d.owedSessionsThatFit, "fits", "fit")} in your open hours. Open more hours: sessions that never get a time are refunded when the plan ends.`;
      case "OPEN_REQUESTS":
        return d.maxOpenRequests === null
          ? `${plural(d.openRequests, "request is", "requests are")} waiting for your answer.`
          : `You have ${d.openRequests} open requests; your limit is ${d.maxOpenRequests}.`;
      case "REQUEST_EXPIRING":
        return `A request lapses at ${when(d.nearestRequestExpiry)} unless you answer it.`;
      case "PLANS_UNPLACED": {
        const waiting = `${plural(d.unplacedPlans, "paid plan is", "paid plans are")} waiting for times`;
        // A deadline already behind us is stated as overdue, never as a target.
        const due = d.nearestPlacementDeadline
          ? Date.parse(d.nearestPlacementDeadline)
          : Number.NaN;
        return due <= now.getTime()
          ? `${waiting}; the first was due by ${when(d.nearestPlacementDeadline)}. Place it now.`
          : `${waiting}; place the first by ${when(d.nearestPlacementDeadline)}.`;
      }
      case "WEEKS_FULL":
        return `Your next two weeks are ${Math.round((d.bookedShare ?? 0) * 100)}% booked.`;
      case "LEARNERS_WAITING":
        return `${plural(d.learnersWaiting, "learner is", "learners are")} waiting for a time you've filled.`;
    }
  });
}

/**
 * "You're in demand": shown on the Requests page and home only when a load
 * signal fires, with the actions that fit. A paused expert sees only the
 * sessions-short line; "Dismiss for 7 days" holds until a new kind of signal.
 */
export function DemandBanner({
  consultantId,
}: Readonly<{ consultantId: string }>) {
  const format = useZonedFormat();
  const router = useRouter();
  const queryClient = useQueryClient();
  const save = useSaveBookingRequestSettings(consultantId);
  // Undefined until mounted: the banner reads the browser's storage and clock,
  // so the server render and the first client render both draw nothing.
  const [dismissal, setDismissal] = useState<Dismissal | null | undefined>(
    undefined,
  );
  useEffect(() => {
    setDismissal(readDismissal(consultantId));
  }, [consultantId]);

  const { data } = useExpertDemand(consultantId);
  // Re-renders an open tab, so a deadline that passes turns into the overdue line.
  const now = useNowTick();

  if (!data || dismissal === undefined) return null;
  const signals = demandSignals(data, now);
  if (signals.length === 0 || dismissalHolds(dismissal, signals, now)) {
    return null;
  }

  const dismiss = () => {
    const next: Dismissal = { at: Date.now(), signals };
    window.localStorage.setItem(dismissKey(consultantId), JSON.stringify(next));
    setDismissal(next);
  };
  // The paused notice is server-rendered from the profile.
  const refresh = () => {
    void queryClient.invalidateQueries({
      queryKey: expertDemandQueryKey(consultantId),
    });
    router.refresh();
  };
  const settingsHref = `/dashboard/consultant/${consultantId}/settings/booking`;
  const short = signals.includes("SESSIONS_SHORT");
  const title = short ? "You need more open hours" : "You're in demand";
  const loadSignals =
    data.isAcceptingRequests && signals.some((s) => s !== "LEARNERS_WAITING");

  return (
    <section
      aria-label={title}
      className="rounded-2xl border border-amber-200 bg-amber-50 p-4 dark:border-amber-900/50 dark:bg-amber-950/30 sm:p-5"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-3">
          <TrendingUp className="mt-0.5 h-5 w-5 shrink-0 text-amber-600 dark:text-amber-400" />
          <div className="min-w-0 space-y-1">
            <p className="text-sm font-semibold text-foreground">{title}</p>
            <ul className="space-y-0.5 text-sm text-foreground">
              {signalLines(data, signals, format, now).map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          </div>
        </div>
        <Button
          variant="ghost"
          size="sm"
          className="-my-1 shrink-0"
          onClick={dismiss}
        >
          <X className="mr-1 h-4 w-4" />
          Dismiss for 7 days
        </Button>
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        {(short || signals.includes("LEARNERS_WAITING")) && (
          <Button size="sm" variant="outline" asChild>
            <Link href={`/dashboard/consultant/${consultantId}/availability`}>
              Add more hours
            </Link>
          </Button>
        )}
        {loadSignals && (
          <Button
            size="sm"
            variant="outline"
            disabled={save.isPending}
            onClick={() =>
              save.mutate(
                {
                  set: { isAcceptingRequests: false },
                  expect: { isAcceptingRequests: true },
                },
                { onSuccess: refresh },
              )
            }
          >
            Pause new bookings
          </Button>
        )}
        {loadSignals && data.bookingMode === "INSTANT" && (
          <Button
            size="sm"
            variant="outline"
            disabled={save.isPending}
            onClick={() =>
              save.mutate(
                {
                  set: { bookingMode: "REQUEST" },
                  expect: { bookingMode: "INSTANT" },
                },
                { onSuccess: refresh },
              )
            }
          >
            Review requests first
          </Button>
        )}
        {(signals.includes("PLANS_UNPLACED") ||
          signals.includes("WEEKS_FULL")) && (
          <Button size="sm" variant="outline" asChild>
            <Link href={`${settingsHref}#max-active-plan-clients`}>
              Limit plan clients
            </Link>
          </Button>
        )}
      </div>
    </section>
  );
}
