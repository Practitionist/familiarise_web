"use client";

import { z } from "zod";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState, type ReactNode } from "react";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  SingleTimePicker,
  type SingleTimeValue,
} from "@/components/scheduling/SingleTimePicker";
import { useToast } from "@/hooks/use-toast";
import { invalidateAvailability } from "@/lib/scheduling/use-availability-window";
import { useViewerZone } from "@/lib/time/use-viewer-zone";
import { formatForViewer } from "@/lib/time/viewer-zone";
import { fetchWithIdentity } from "@/lib/auth/identity-header";
import { makeUpStartDeadline, MAKEUP_WINDOW_DAYS } from "@/lib/booking/misses";
import { makeUpOf } from "@/lib/appointments/stored-session-numbers";
import { fullClassDays } from "@/lib/booking/class-day-counts";

import {
  SessionConfirmDialog,
  type PendingConfirm,
} from "./SessionConfirmDialog";
import type { SessionRowAction } from "./SessionSchedule";

type NullableDate = Date | string | null;

/** One class session as the detail read carries it (#1780 row 4). */
export interface ClassSessionRow {
  id: string;
  ordinal: number;
  startsAt: Date | string;
  endsAt?: Date | string;
  completionStatus: string | null;
  hostCancelledAt?: NullableDate;
  /** #1569 — a held session that lost too much time; owed a make-up like a cancel. */
  voidedAt?: NullableDate;
  outcome?: string | null;
  outcomeConfirmedAt?: NullableDate;
  seatsSettledAt?: NullableDate;
  deletedAt?: NullableDate;
  isTentative?: boolean | null;
}

export const toDate = (v: Date | string) =>
  v instanceof Date ? v : new Date(v);

/** A skipped session's answer when no money moved because the learner had not paid their own charge yet. */
const noMoneyMoved = z.object({
  amountRefundedPaise: z.literal(0),
  rail: z.literal("GATEWAY"),
});

export async function postSessionAction(
  url: string,
  body?: unknown,
  headers: Record<string, string> = {},
) {
  const res = await fetchWithIdentity(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) throw new Error(data.error ?? "Something went wrong");
  return data;
}

const missedAt = (s: ClassSessionRow) => s.hostCancelledAt ?? s.voidedAt;

/** A make-up or a move keeps the session's length; 60 minutes when the read lacks an end. */
export function sessionMinutesOf(s: ClassSessionRow): number {
  if (!s.endsAt) return 60;
  const span = toDate(s.endsAt).getTime() - toDate(s.startsAt).getTime();
  return span > 0 ? Math.round(span / 60_000) : 60;
}

/**
 * The missed source of each ordinal (host-cancelled or voided), and its live
 * make-up if one exists — started or held too, so the host is not offered a
 * second one.
 */
function pairs(sessions: ClassSessionRow[]) {
  return sessions
    .filter((s) => missedAt(s) && !s.seatsSettledAt)
    .map((source) => ({ source, makeUp: makeUpOf(sessions, source) }));
}

/**
 * #1780 row 4 — the per-session controls of a class. The host cancels one
 * future session from that session's row and schedules its make-up within
 * 14 days (E-6); a seat holder who cannot make a make-up takes that session
 * back (E-3b). Row actions go to the session list: the host schedules a
 * make-up from the cancelled session's row in a dialog.
 */
export function useClassSessionActions({
  appointmentId,
  classId,
  expertProfileId,
  sessions,
  role,
  liveSeats,
  schedulingZone,
  seatPriceFree,
  unitLabel,
  onChanged,
}: Readonly<{
  appointmentId: string;
  /** The class, so the make-up picker counts its co-hosts' time. */
  classId: string | null;
  /** The host whose calendar labels make-up times. */
  expertProfileId: string | null;
  sessions: ClassSessionRow[];
  role: "expert" | "learner";
  /** Live learner seats on the class; with none there is no session cancel, the class is re-planned. */
  liveSeats: number;
  /** The class's scheduling zone, which its two-sessions-a-day cap is counted in. */
  schedulingZone: string | null;
  /** The learner's own seat was free (no charge, no credit spent): a skipped make-up has nothing to refund. */
  seatPriceFree: boolean;
  /** The seat's per-session amount, e.g. "₹1,000"; null when unknown. */
  unitLabel: string | null;
  onChanged: () => void;
}>): {
  rowActions: (occurrenceId: string) => SessionRowAction[];
  notices: ReactNode;
  dialog: ReactNode;
} {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const viewer = useViewerZone();
  const [makeUpAt, setMakeUpAt] = useState<
    Record<string, SingleTimeValue | null>
  >({});
  const [pending, setPending] = useState<PendingConfirm | null>(null);
  const [makeUpFor, setMakeUpFor] = useState<string | null>(null);
  // The days the class already meets twice: the make-up door refuses a third session.
  const fullDays = useMemo(
    () =>
      schedulingZone
        ? {
            zone: schedulingZone,
            days: fullClassDays(sessions, schedulingZone),
          }
        : undefined,
    [sessions, schedulingZone],
  );
  const base = `/api/appointments/${appointmentId}/occurrences`;
  const done = (title: string) => () => {
    toast({ title });
    onChanged();
  };
  const failed = (title: string) => (error: Error) =>
    toast({ title, description: error.message, variant: "destructive" });

  const cancel = useMutation({
    mutationFn: (id: string) => postSessionAction(`${base}/${id}/cancel`),
    onSuccess: done("Session cancelled"),
    onError: failed("Couldn't cancel this session"),
  });
  const makeUp = useMutation({
    mutationFn: (args: { id: string; startsAt: string }) =>
      postSessionAction(`${base}/${args.id}/make-up`, {
        startsAt: args.startsAt,
      }),
    onSuccess: done("Make-up scheduled"),
    onError: (error: Error) => {
      failed("Couldn't book the make-up")(error);
      // The picker was read before whatever the server refused.
      void invalidateAvailability(queryClient, expertProfileId ?? undefined);
    },
  });
  const skip = useMutation({
    mutationFn: (id: string) => postSessionAction(`${base}/${id}/skip-make-up`),
    // A learner who had not paid gets no money back: their extra charge is lower.
    onSuccess: (answer: unknown) =>
      done(
        noMoneyMoved.safeParse(answer).success
          ? "This session is taken off your extra charge"
          : "Session refunded",
      )(),
    onError: failed("Couldn't refund this session"),
  });

  const now = Date.now();
  const open = pairs(sessions);
  const when = (d: Date | string) =>
    formatForViewer(toDate(d), viewer, "EEE d MMM, h:mm a");
  const skipUnit = unitLabel ? ` (${unitLabel})` : "";
  const refundUnit = unitLabel ? ` ${unitLabel}` : " one session";
  const dialog = (
    <SessionConfirmDialog pending={pending} onClose={() => setPending(null)} />
  );

  if (role === "learner") {
    // Skippable only while the make-up is still ahead (the server's rule).
    const skippable = open.filter(
      (p) => p.makeUp && toDate(p.makeUp.startsAt).getTime() > now,
    );
    return {
      rowActions: () => [],
      dialog,
      notices:
        skippable.length === 0 ? null : (
          <div className="space-y-2">
            {skippable.map(({ source, makeUp: row }) => (
              <div
                key={source.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-muted/40 p-3 text-sm"
              >
                <span>
                  Make-up for the {when(source.startsAt)} session is on{" "}
                  {row && when(row.startsAt)}.
                </span>
                {!seatPriceFree && (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={skip.isPending}
                    onClick={() =>
                      setPending({
                        title: "Refund this session?",
                        body: `This session${skipUnit} comes back to you instead of the make-up. You keep your seat for the rest of the series.`,
                        confirmLabel: "Can't make it — refund this session",
                        onConfirm: () => skip.mutate(source.id),
                      })
                    }
                  >
                    Can&apos;t make it — refund this session
                  </Button>
                )}
              </div>
            ))}
          </div>
        ),
    };
  }

  const cancellable = new Set(
    sessions
      .filter(
        (s) =>
          liveSeats > 0 &&
          !s.deletedAt &&
          s.completionStatus === "SCHEDULED" &&
          toDate(s.startsAt).getTime() > now,
      )
      .map((s) => s.id),
  );
  const owed = new Map(
    open.filter((p) => !p.makeUp).map((p) => [p.source.id, p.source]),
  );
  const rowActions = (occurrenceId: string): SessionRowAction[] => {
    const actions: SessionRowAction[] = [];
    if (owed.has(occurrenceId)) {
      actions.push({
        key: "make-up",
        label: "Schedule make-up",
        disabled: makeUp.isPending,
        onSelect: () => setMakeUpFor(occurrenceId),
      });
    }
    if (cancellable.has(occurrenceId)) {
      actions.push({
        key: "cancel-session",
        label: "Cancel this session",
        destructive: true,
        disabled: cancel.isPending,
        onSelect: () =>
          setPending({
            title: "Cancel this session?",
            body: `Learners are told; you have ${MAKEUP_WINDOW_DAYS} days to schedule a make-up or each seat is refunded${refundUnit}.`,
            confirmLabel: "Cancel this session",
            onConfirm: () => cancel.mutate(occurrenceId),
          }),
      });
    }
    return actions;
  };

  const source = makeUpFor ? owed.get(makeUpFor) : undefined;
  // The server's deadline: the make-up starts by it, and may end after it.
  const by = source ? makeUpStartDeadline(source, new Date(now)) : null;
  const picked = source ? (makeUpAt[source.id] ?? null) : null;
  const makeUpDialog = (
    <Dialog
      open={!!source}
      onOpenChange={(isOpen) => !isOpen && setMakeUpFor(null)}
    >
      {source && by && (
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Schedule a make-up</DialogTitle>
            <DialogDescription>
              {source.voidedAt ? "Missed" : "Cancelled"} {when(source.startsAt)}{" "}
              — make up by {when(by)}.
            </DialogDescription>
          </DialogHeader>
          <DialogBody>
            {expertProfileId && (
              <SingleTimePicker
                className="w-full"
                expertId={expertProfileId}
                zone={viewer.zone}
                theme="light"
                audience="host"
                sessionMinutes={sessionMinutesOf(source)}
                purpose="makeup"
                event={classId ? { classId } : undefined}
                latestStart={by}
                fullDays={fullDays}
                value={picked}
                onChange={(next) =>
                  setMakeUpAt((m) => ({ ...m, [source.id]: next }))
                }
              />
            )}
          </DialogBody>
          <DialogFooter>
            <Button variant="outline" onClick={() => setMakeUpFor(null)}>
              Not now
            </Button>
            <Button
              disabled={!picked || makeUp.isPending}
              onClick={() => {
                if (!picked) return;
                makeUp.mutate(
                  { id: source.id, startsAt: picked.startsAt },
                  { onSuccess: () => setMakeUpFor(null) },
                );
              }}
            >
              Schedule make-up
            </Button>
          </DialogFooter>
        </DialogContent>
      )}
    </Dialog>
  );
  return {
    rowActions,
    notices: null,
    dialog: (
      <>
        {dialog}
        {makeUpDialog}
      </>
    ),
  };
}
