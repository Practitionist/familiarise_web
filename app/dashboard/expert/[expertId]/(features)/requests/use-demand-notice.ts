"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { z } from "zod";

import { useNowTick } from "@/hooks/use-now-tick";
import {
  demandSignals,
  dismissalHolds,
  sessionsShortOf,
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
  // A dismissal stored before this was kept counts as none short, so the notice returns once.
  sessionsShort: z.number().default(0),
});
type Dismissal = z.infer<typeof dismissalSchema>;

const dismissKey = (expertId: string) => `fw:demand-dismissed:${expertId}`;

function readDismissal(expertId: string): Dismissal | null {
  try {
    const raw = window.localStorage.getItem(dismissKey(expertId));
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
 * The demand notice's facts and actions, shared by the Requests banner and the
 * Home panel. Null unless a load signal fires; a paused expert gets only the
 * sessions-short line. A dismissal holds for 7 days, or until a new kind of signal or more sessions short.
 */
export function useDemandNotice(expertId: string) {
  const format = useZonedFormat();
  const router = useRouter();
  const queryClient = useQueryClient();
  const save = useSaveBookingRequestSettings(expertId);
  // Undefined until mounted: the banner reads the browser's storage and clock,
  // so the server render and the first client render both draw nothing.
  const [dismissal, setDismissal] = useState<Dismissal | null | undefined>(
    undefined,
  );
  useEffect(() => {
    setDismissal(readDismissal(expertId));
  }, [expertId]);

  const { data } = useExpertDemand(expertId);
  // Re-renders an open tab, so a deadline that passes turns into the overdue line.
  const now = useNowTick();

  if (!data || dismissal === undefined) return null;
  const signals = demandSignals(data, now);
  const sessionsShort = sessionsShortOf(data);
  if (
    signals.length === 0 ||
    dismissalHolds(dismissal, { signals, sessionsShort }, now)
  ) {
    return null;
  }

  const dismiss = () => {
    const next: Dismissal = { at: Date.now(), signals, sessionsShort };
    window.localStorage.setItem(dismissKey(expertId), JSON.stringify(next));
    setDismissal(next);
  };
  // The paused notice is server-rendered from the profile.
  const refresh = () => {
    void queryClient.invalidateQueries({
      queryKey: expertDemandQueryKey(expertId),
    });
    router.refresh();
  };
  const settingsHref = `/dashboard/expert/${expertId}/settings/booking`;
  const short = signals.includes("SESSIONS_SHORT");
  const loadSignals =
    data.isAcceptingRequests && signals.some((s) => s !== "LEARNERS_WAITING");

  return {
    title: short ? "You need more open hours" : "You're in demand",
    lines: signalLines(data, signals, format, now),
    dismiss,
    pending: save.isPending,
    pause: loadSignals
      ? () =>
          save.mutate(
            {
              set: { isAcceptingRequests: false },
              expect: { isAcceptingRequests: true },
            },
            { onSuccess: refresh },
          )
      : null,
    reviewFirst:
      loadSignals && data.bookingMode === "INSTANT"
        ? () =>
            save.mutate(
              {
                set: { bookingMode: "REQUEST" },
                expect: { bookingMode: "INSTANT" },
              },
              { onSuccess: refresh },
            )
        : null,
    planLimitHref:
      signals.includes("PLANS_UNPLACED") || signals.includes("WEEKS_FULL")
        ? `${settingsHref}#max-active-plan-clients`
        : null,
    addHoursHref:
      short || signals.includes("LEARNERS_WAITING")
        ? `/dashboard/expert/${expertId}/availability`
        : null,
  };
}
