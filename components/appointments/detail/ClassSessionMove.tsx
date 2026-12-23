"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState, type ReactNode } from "react";
import { z } from "zod";

import {
  SingleTimePicker,
  type SingleTimeValue,
} from "@/components/scheduling/SingleTimePicker";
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
import { createSubmissionKeys } from "@/lib/api/submission-key";
import { useToast } from "@/hooks/use-toast";
import { storedSessionNumbers } from "@/lib/appointments/stored-session-numbers";
import { fetchWithIdentity } from "@/lib/auth/identity-header";
import { fullClassDays, holdsItsDay } from "@/lib/booking/class-day-counts";
import { RESCHEDULE_LEAD_TIME_MS } from "@/lib/booking/lead-time";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";
import { invalidateAvailability } from "@/lib/scheduling/use-availability-window";
import { useViewerZone } from "@/lib/time/use-viewer-zone";
import { formatForViewer } from "@/lib/time/viewer-zone";
import { formatCurrencyAmount } from "@/utils/formatting";

import {
  postSessionAction,
  sessionMinutesOf,
  toDate,
  type ClassSessionRow,
} from "./ClassSessionControls";
import {
  SessionConfirmDialog,
  type PendingConfirm,
} from "./SessionConfirmDialog";
import type { SessionRowAction } from "./SessionSchedule";

const MovedSessionsSchema = z.object({
  sessions: z.array(
    z.object({
      occurrenceId: z.string(),
      movedFrom: z.string(),
      share: z
        .object({
          amountPaise: z.number(),
          credit: z.boolean(),
          taken: z.enum(["refunded", "pending", "owed"]).nullable(),
        })
        .nullable(),
    }),
  ),
});
const MoveAnswerSchema = z.object({ attendeesWithClash: z.number() });

const TAKEN_WORDS = {
  refunded: "returned to you",
  pending: "refund on its way",
  owed: "refund due, not sent yet",
} as const;

/** What a learner gets back for one session, in words. */
const shareWords = (share: { amountPaise: number; credit: boolean }) =>
  share.credit
    ? "this session's credit"
    : formatCurrencyAmount(share.amountPaise, SETTLEMENT_CURRENCY);

/**
 * "Move this session" on a sold class. The host picks one new time and reads
 * what changes before saving; a learner who bought before the move sees the
 * old time and may take that session's share back until it starts.
 */
export function useClassSessionMoves({
  appointmentId,
  classId,
  expertProfileId,
  sessions,
  role,
  liveSeats,
  schedulingZone,
  onChanged,
}: Readonly<{
  appointmentId: string;
  /** Null for any booking that is not a class, which turns the hook off. */
  classId: string | null;
  expertProfileId: string | null;
  sessions: ClassSessionRow[];
  role: "consultant" | "consultee";
  /** With no live learner seat the class is planned again with Set times instead. */
  liveSeats: number;
  schedulingZone: string | null;
  onChanged: () => void;
}>): {
  rowActions: (occurrenceId: string) => SessionRowAction[];
  /** "Moved from …" on a session the host moved. */
  rowNote: (occurrenceId: string) => string | null;
  /** Shown while the moved sessions can't be read, with a retry. */
  problem: ReactNode;
  dialog: ReactNode;
} {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const viewer = useViewerZone();
  const [keyFor] = useState(createSubmissionKeys);
  const [movingId, setMovingId] = useState<string | null>(null);
  const [picked, setPicked] = useState<SingleTimeValue | null>(null);
  const [pending, setPending] = useState<PendingConfirm | null>(null);
  const url = `/api/appointments/${appointmentId}/move-sessions`;
  const queryKey = ["class-moved-sessions", appointmentId];
  const moved = useQuery({
    queryKey,
    enabled: classId !== null,
    queryFn: async () => {
      const response = await fetchWithIdentity(url);
      if (!response.ok) throw new Error("Couldn't load the moved sessions.");
      return MovedSessionsSchema.parse(await response.json()).sessions;
    },
  });
  const movedById = new Map(moved.data?.map((m) => [m.occurrenceId, m]));
  const numbers = useMemo(() => storedSessionNumbers(sessions), [sessions]);
  const when = (d: Date | string) =>
    formatForViewer(toDate(d), viewer, "EEE d MMM, h:mm a");
  const changed = () => {
    void queryClient.invalidateQueries({ queryKey });
    onChanged();
  };
  const failed = (title: string) => (error: Error) => {
    toast({ title, description: error.message, variant: "destructive" });
    void queryClient.invalidateQueries({ queryKey });
  };
  const close = () => {
    setMovingId(null);
    setPicked(null);
  };

  const move = useMutation({
    mutationFn: async (args: { occurrenceId: string; startsAt: string }) => {
      const body = { moves: [args] };
      return MoveAnswerSchema.parse(
        await postSessionAction(url, body, { "Idempotency-Key": keyFor(body) }),
      );
    },
    onSuccess: ({ attendeesWithClash: busy }) => {
      close();
      toast({
        title: "Session moved. Learners have been told.",
        ...(busy > 0
          ? {
              description: `${busy === 1 ? "1 learner already has" : `${busy} learners already have`} another session then.`,
            }
          : {}),
      });
      changed();
    },
    onError: (error: Error) => {
      failed("Couldn't move this session")(error);
      // The picker was read before whatever the server refused.
      void invalidateAvailability(queryClient, expertProfileId ?? undefined);
    },
  });
  const giveUp = useMutation({
    mutationFn: (args: {
      id: string;
      share: { amountPaise: number; credit: boolean };
    }) =>
      postSessionAction(
        `/api/appointments/${appointmentId}/occurrences/${args.id}/give-up`,
        { amountPaise: args.share.amountPaise, credit: args.share.credit },
      ),
    onSuccess: (_answer, { share }) => {
      toast({
        title: share.credit
          ? "Our team will return this session's credit"
          : "Refund started for this session",
      });
      changed();
    },
    onError: failed("Couldn't refund this session"),
  });

  const now = Date.now();
  const upcoming = sessions.filter(
    (s) =>
      !s.deletedAt &&
      !s.isTentative &&
      s.completionStatus === "SCHEDULED" &&
      toDate(s.startsAt).getTime() > now,
  );

  const blockedBecause = (s: ClassSessionRow): string | undefined => {
    const instead = "Cancel it and schedule a make-up instead.";
    if (numbers.get(s.id)?.makeUp) return "A make-up can't be moved.";
    if (movedById.has(s.id)) return `Already moved once. ${instead}`;
    if (toDate(s.startsAt).getTime() < now + RESCHEDULE_LEAD_TIME_MS) {
      return `Starts in less than 24 hours. ${instead}`;
    }
    return moved.isError
      ? "Couldn't check whether this session was moved before."
      : undefined;
  };
  const hostActions = (s: ClassSessionRow): SessionRowAction[] => {
    if (liveSeats === 0) return [];
    const reason = blockedBecause(s);
    return [
      {
        key: "move-session",
        label: "Move this session",
        disabled: reason !== undefined || move.isPending || moved.isPending,
        blockedBecause: reason,
        onSelect: () => setMovingId(s.id),
      },
    ];
  };
  const learnerActions = (s: ClassSessionRow): SessionRowAction[] => {
    const share = movedById.get(s.id)?.share;
    if (!share || share.taken) return [];
    const words = shareWords(share);
    return [
      {
        key: "give-up-session",
        label: `Can't make it? Get ${words} back`,
        disabled: giveUp.isPending,
        onSelect: () =>
          setPending({
            title: share.credit
              ? "Give this session up?"
              : `Get ${words} back for this session?`,
            body: `${share.credit ? "Our team returns this session's credit to you" : `${words} comes back to you`} for the session on ${when(s.startsAt)}. You keep your seat for the other sessions. You can do this until the session starts, and it can't be undone.`,
            confirmLabel: share.credit ? "Give it up" : `Get ${words} back`,
            onConfirm: () => giveUp.mutate({ id: s.id, share }),
          }),
      },
    ];
  };
  const rowActions = (occurrenceId: string): SessionRowAction[] => {
    const session = upcoming.find((s) => s.id === occurrenceId);
    if (!session) return [];
    return role === "consultant"
      ? hostActions(session)
      : learnerActions(session);
  };
  const rowNote = (occurrenceId: string): string | null => {
    const row = movedById.get(occurrenceId);
    if (!row) return null;
    const from = `Moved from ${when(row.movedFrom)}`;
    if (!row.share?.taken) return from;
    return `${from} · ${row.share.credit ? "Credit for this session is being returned" : `${shareWords(row.share)} ${TAKEN_WORDS[row.share.taken]}`}`;
  };

  const session = upcoming.find((s) => s.id === movingId);
  const others = useMemo(
    () => sessions.filter((s) => s.id !== movingId && holdsItsDay(s)),
    [sessions, movingId],
  );
  const staying = useMemo(
    () =>
      others.map((s) => {
        const startMs = toDate(s.startsAt).getTime();
        return { startMs, endMs: startMs + sessionMinutesOf(s) * 60_000 };
      }),
    [others],
  );
  // The moving session leaves its own day, so only the others can fill one.
  const fullDays = useMemo(
    () =>
      schedulingZone
        ? { zone: schedulingZone, days: fullClassDays(others, schedulingZone) }
        : undefined,
    [others, schedulingZone],
  );
  const stayingAhead = upcoming.length - 1;
  return {
    rowActions,
    rowNote,
    problem: moved.isError ? (
      <div
        role="alert"
        className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-muted/40 p-3 text-sm"
      >
        <p>
          {role === "consultant"
            ? "Couldn't check which sessions were moved."
            : "Couldn't check for moved sessions and what you can get back."}
        </p>
        <Button
          variant="outline"
          size="sm"
          disabled={moved.isFetching}
          onClick={() => void moved.refetch()}
        >
          Try again
        </Button>
      </div>
    ) : null,
    dialog: (
      <>
        <SessionConfirmDialog
          pending={pending}
          onClose={() => setPending(null)}
        />
        <Dialog open={!!session} onOpenChange={(open) => !open && close()}>
          {session && (
            <DialogContent>
              <DialogHeader>
                <DialogTitle>Move this session</DialogTitle>
                <DialogDescription>
                  Session {session.ordinal} is on {when(session.startsAt)}. Pick
                  one new time at least 24 hours away. A session can be moved
                  once.
                </DialogDescription>
              </DialogHeader>
              <DialogBody className="space-y-4">
                {expertProfileId && (
                  <SingleTimePicker
                    className="w-full"
                    consultantId={expertProfileId}
                    zone={viewer.zone}
                    theme="light"
                    audience="host"
                    sessionMinutes={sessionMinutesOf(session)}
                    purpose="retime"
                    event={classId ? { classId, moving: true } : undefined}
                    fullDays={fullDays}
                    ownHoursOnly
                    staying={staying}
                    value={picked}
                    onChange={setPicked}
                  />
                )}
                {picked && (
                  <div
                    role="status"
                    className="space-y-1 rounded-xl border border-border bg-muted/40 p-3 text-sm"
                  >
                    <p className="font-medium tabular-nums">
                      {when(session.startsAt)} → {when(picked.startsAt)}
                    </p>
                    <p className="text-muted-foreground">
                      {stayingAhead === 0
                        ? "No other session changes."
                        : `The other ${stayingAhead === 1 ? "upcoming session keeps its time" : `${stayingAhead} upcoming sessions keep their times`}.`}
                    </p>
                    <p className="text-muted-foreground">
                      Learners are told now. Anyone who can&apos;t make it may
                      keep their seat and take this session&apos;s share back
                      until it starts.
                    </p>
                  </div>
                )}
              </DialogBody>
              <DialogFooter>
                <Button variant="outline" onClick={close}>
                  Not now
                </Button>
                <Button
                  disabled={!picked || move.isPending}
                  onClick={() =>
                    picked &&
                    move.mutate({
                      occurrenceId: session.id,
                      startsAt: picked.startsAt,
                    })
                  }
                >
                  Move this session
                </Button>
              </DialogFooter>
            </DialogContent>
          )}
        </Dialog>
      </>
    ),
  };
}
