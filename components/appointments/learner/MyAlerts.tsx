"use client";

import Link from "next/link";
import type { ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { BellRing } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import {
  LEARNER_BACKUP_INTEREST_QUERY_KEY,
  EVENT_WAITLIST_QUERY_KEY,
} from "@/lib/booking/interest/query-keys";
import {
  backupBookHref,
  fetchBackupInterest,
} from "@/lib/booking/interest/backup-interest-list";
import {
  formatForViewer,
  type ViewerZone,
  formatInViewerZone,
} from "@/lib/time/viewer-zone";
import {
  EventWaitlistListResponseSchema,
  type BackupInterestEntry,
  type EventWaitlistAlert,
} from "@/schemas/interest";
import { timeRange } from "@/lib/time/time-range";

const DAY_FORMAT = "EEE, d MMM";
const SESSION_FORMAT = `${DAY_FORMAT} · h:mm a`;
/** The default button size on a phone, the compact one from `sm` up. */
const ROW_ACTION = "h-9 px-4 text-sm sm:h-8 sm:px-3 sm:text-xs";

async function fetchEventWaitlist(): Promise<EventWaitlistAlert[]> {
  const res = await fetch("/api/scheduling/event-waitlist");
  if (!res.ok) return [];
  const parsed = EventWaitlistListResponseSchema.safeParse(
    await res.json().catch(() => null),
  );
  return parsed.success ? parsed.data.data : [];
}

async function failureMessage(res: Response, fallback: string) {
  const body: unknown = await res.json().catch(() => null);
  const message =
    body && typeof body === "object" && "error" in body
      ? body.error
      : undefined;
  return typeof message === "string" ? message : fallback;
}

function windowText(entry: BackupInterestEntry, zone: ViewerZone): string {
  const start = new Date(entry.windowStart);
  const end = new Date(entry.windowEnd);
  if (Number.isNaN(start.getTime())) return "";
  return Number.isNaN(end.getTime())
    ? formatForViewer(start, zone, SESSION_FORMAT)
    : `${formatInViewerZone(start, zone.zone, DAY_FORMAT)} · ${timeRange(start, end, zone.zone, { named: !zone.own })}`;
}

/** Checkout rejects a start in the past, so a window already under way cannot be booked. */
function hasStarted(entry: BackupInterestEntry, nowMs: number): boolean {
  return new Date(entry.windowStart).getTime() <= nowMs;
}

function backupStatusText(entry: BackupInterestEntry, nowMs: number): string {
  if (hasStarted(entry, nowMs)) return " · This time has started";
  return entry.status === "NOTIFIED"
    ? " · This time opened"
    : " · Waiting for this time to open";
}

export interface AlertRow {
  key: string;
  title: string;
  detail: string;
  /** Set while the alert can be booked now, so it waits on the learner. */
  openTitle?: string;
  actions: ReactNode;
}

/**
 * The learner's open notify-only alerts: seats on sold-out webinars and
 * classes, and 1:1 windows they asked to hear about. Both reads answer for the
 * signed-in user, so pass `enabled` false on anyone else's dashboard.
 */
export function useMyAlerts(
  viewerZone: ViewerZone,
  {
    enabled = true,
    actionClass = ROW_ACTION,
  }: Readonly<{ enabled?: boolean; actionClass?: string }> = {},
): { rows: AlertRow[]; isLoading: boolean; isError: boolean } {
  const queryClient = useQueryClient();
  const { toast } = useToast();

  const waitlist = useQuery({
    queryKey: EVENT_WAITLIST_QUERY_KEY,
    staleTime: 60_000,
    queryFn: fetchEventWaitlist,
    enabled,
  });
  const backup = useQuery({
    queryKey: LEARNER_BACKUP_INTEREST_QUERY_KEY,
    staleTime: 60_000,
    queryFn: fetchBackupInterest,
    enabled,
  });

  const leaveWaitlist = useMutation({
    mutationFn: async (alert: EventWaitlistAlert) => {
      const res = await fetch("/api/scheduling/event-waitlist", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind: alert.kind, eventId: alert.eventId }),
      });
      if (!res.ok)
        throw new Error(await failureMessage(res, "Could not leave"));
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: EVENT_WAITLIST_QUERY_KEY,
      });
      toast({ title: "You left the waitlist" });
    },
    onError: (err: Error) =>
      toast({
        title: "Couldn't leave the waitlist",
        description: err.message,
        variant: "destructive",
      }),
  });

  const stopBackup = useMutation({
    mutationFn: async (id: string) => {
      const res = await fetch(
        `/api/scheduling/backup-interest?id=${encodeURIComponent(id)}`,
        { method: "DELETE" },
      );
      if (!res.ok) {
        throw new Error(
          await failureMessage(res, "Could not update notification preference"),
        );
      }
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: LEARNER_BACKUP_INTEREST_QUERY_KEY,
      });
      toast({
        title: "Notification removed",
        description: "You won't be notified about this time.",
      });
    },
    onError: (err: Error) =>
      toast({
        title: "Couldn't update notification",
        description: err.message,
        variant: "destructive",
      }),
  });

  const isLoading = waitlist.isLoading || backup.isLoading;
  const isError = waitlist.isError || backup.isError;
  if (!enabled) return { rows: [], isLoading: false, isError: false };
  const nowMs = Date.now();
  const waitlistRows = (waitlist.data ?? []).map((alert): AlertRow => {
    const seatOpen =
      alert.status === "NOTIFIED" && alert.seatAvailable && !alert.notForYou;
    const seatText = alert.notForYou
      ? `A seat is open, but not for you. ${alert.notForYou} You keep your place.`
      : seatOpen
        ? "A seat is open"
        : "Waiting for a seat";
    const next = alert.nextSessionAt
      ? `Next session ${formatForViewer(new Date(alert.nextSessionAt), viewerZone, SESSION_FORMAT)}`
      : "No session scheduled";
    return {
      key: `${alert.kind}:${alert.eventId}`,
      title: alert.planTitle,
      detail: alert.awaitsDates
        ? "Dates to be announced · We'll tell you when they are set"
        : `${next} · ${seatText}`,
      openTitle: seatOpen ? `A seat opened in ${alert.planTitle}` : undefined,
      actions: (
        <div className="flex flex-wrap items-center gap-2">
          {seatOpen && (
            <Button size="sm" className={actionClass} asChild>
              <Link href={alert.checkoutHref}>Seat open — book now</Link>
            </Button>
          )}
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={actionClass}
            disabled={leaveWaitlist.isPending}
            onClick={() => leaveWaitlist.mutate(alert)}
          >
            Leave
          </Button>
        </div>
      ),
    };
  });
  const backupRows = (backup.data ?? [])
    .filter((entry) => new Date(entry.windowEnd).getTime() > nowMs)
    .map((entry): AlertRow => {
      const open = entry.status === "NOTIFIED" && !hasStarted(entry, nowMs);
      const expert = entry.expertProfile?.user.name ?? "Your expert";
      return {
        key: entry.id,
        title: expert,
        detail: `${windowText(entry, viewerZone)}${backupStatusText(entry, nowMs)}`,
        openTitle: open
          ? `A time opened with ${entry.expertProfile?.user.name ?? "your expert"}`
          : undefined,
        actions: (
          <div className="flex flex-wrap items-center gap-2">
            {open && (
              <Button size="sm" className={actionClass} asChild>
                <Link href={backupBookHref(entry)}>Book now</Link>
              </Button>
            )}
            <Button
              type="button"
              variant="outline"
              size="sm"
              className={actionClass}
              disabled={stopBackup.isPending}
              onClick={() => stopBackup.mutate(entry.id)}
            >
              Stop notifying me
            </Button>
          </div>
        ),
      };
    });
  return { rows: [...waitlistRows, ...backupRows], isLoading, isError };
}

export const NOTHING_HELD =
  "Nothing is held for you. First to book gets the seat or the time.";

/** The alerts as their own card, on Appointments. Hidden when there are none. */
export function MyAlerts({ viewerZone }: Readonly<{ viewerZone: ViewerZone }>) {
  const { rows } = useMyAlerts(viewerZone);
  if (rows.length === 0) return null;

  return (
    <section
      aria-label="My alerts"
      data-testid="my-alerts"
      className="rounded-xl border border-border bg-card px-4 py-3"
    >
      <h2 className="flex items-center gap-2 text-sm font-semibold text-foreground">
        <BellRing className="h-4 w-4" aria-hidden />
        My alerts
      </h2>
      <p className="mt-1 text-xs text-muted-foreground">{NOTHING_HELD}</p>
      <ul className="mt-3 divide-y divide-border">
        {rows.map((row) => (
          <li
            key={row.key}
            className="flex flex-wrap items-center justify-between gap-3 py-2.5"
          >
            <div className="min-w-0">
              <p className="truncate text-sm font-medium">{row.title}</p>
              <p className="text-xs text-muted-foreground">{row.detail}</p>
            </div>
            {row.actions}
          </li>
        ))}
      </ul>
    </section>
  );
}
