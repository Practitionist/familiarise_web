"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState, type ReactNode } from "react";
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { createSubmissionKeys } from "@/lib/api/submission-key";
import { useToast } from "@/hooks/use-toast";
import { storedSessionNumbers } from "@/lib/appointments/stored-session-numbers";
import { fetchWithIdentity } from "@/lib/auth/identity-header";
import { fullClassDays, holdsItsDay } from "@/lib/booking/class-day-counts";
import { RESCHEDULE_LEAD_TIME_MS } from "@/lib/booking/lead-time";
import { MOVES_SHOWN } from "@/lib/booking/session-moves";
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

const ShareSchema = z
  .object({
    amountPaise: z.number(),
    cancelledPaise: z.number().optional(),
    credit: z.boolean(),
    toOrganisation: z.literal(true).optional(),
    taken: z.enum(["refunded", "pending", "owed"]).nullable(),
  })
  .nullable();
const ChangedSessionsSchema = z.object({
  sessions: z.array(
    z.object({
      occurrenceId: z.string(),
      movedFrom: z.string(),
      share: ShareSchema,
    }),
  ),
  /** The dates the host added after the sale. */
  added: z.array(
    z.object({
      occurrenceId: z.string(),
      outsideUsualDays: z.boolean(),
      giveBackUntil: z.string().nullable(),
      share: ShareSchema,
    }),
  ),
});
const MoveAnswerSchema = z.object({ attendeesWithClash: z.number() });

const ORGANISATION_TAKEN_WORDS = {
  refunded: "returned to your organisation",
  pending: "on its way back to your organisation",
  owed: "due back to your organisation, not sent yet",
} as const;
const TAKEN_WORDS = {
  refunded: "returned to you",
  pending: "refund on its way",
  owed: "refund due, not sent yet",
} as const;

type Share = {
  amountPaise: number;
  cancelledPaise?: number;
  credit: boolean;
  /** An organisation paid for the seat, so its money goes back there. */
  toOrganisation?: true;
};
/** What a learner gets back for one session, in words. */
const shareWords = (share: Share) =>
  share.credit
    ? "this session's credit"
    : formatCurrencyAmount(share.amountPaise, SETTLEMENT_CURRENCY);

/** The offer and its dialog: the credit, the money and who gets it, or for a charge not paid yet how much less it is. */
function shareOffer(share: Share, on: string, until: string) {
  const rest = `for the session on ${on}. You keep your seat for the other sessions. You can do this until ${until}, and it can't be undone.`;
  if (share.cancelledPaise) {
    const less = formatCurrencyAmount(
      share.cancelledPaise,
      SETTLEMENT_CURRENCY,
    );
    return {
      label: `Can't make it? Pay ${less} less`,
      title: `Pay ${less} less and give this session up?`,
      body: `${less} of your extra charge is cancelled ${rest}`,
      confirmLabel: `Pay ${less} less`,
      done: "Your extra charge is lower now",
    };
  }
  const words = shareWords(share);
  if (share.toOrganisation) {
    return {
      label: "Can't make it? Give this session back",
      title: "Give this session back?",
      body: `${words} goes back to the organisation that paid for your seat ${rest}`,
      confirmLabel: "Give it back",
      done: "This session's money is on its way back to your organisation",
    };
  }
  return share.credit
    ? {
        label: `Can't make it? Get ${words} back`,
        title: "Give this session up?",
        body: `Our team returns this session's credit to you ${rest}`,
        confirmLabel: "Give it up",
        done: "Our team will return this session's credit",
      }
    : {
        label: `Can't make it? Get ${words} back`,
        title: `Get ${words} back for this session?`,
        body: `${words} comes back to you ${rest}`,
        confirmLabel: `Get ${words} back`,
        done: "Refund started for this session",
      };
}

/** What a session already given up says beside its old time. */
function takenNote(share: Share & { taken: keyof typeof TAKEN_WORDS }): string {
  if (share.credit) return "Credit for this session is being returned";
  if (share.cancelledPaise) {
    return `${formatCurrencyAmount(share.cancelledPaise, SETTLEMENT_CURRENCY)} taken off your extra charge`;
  }
  const words = share.toOrganisation ? ORGANISATION_TAKEN_WORDS : TAKEN_WORDS;
  return `${shareWords(share)} ${words[share.taken]}`;
}

/** Whether a give-back deadline has passed; renders again as each of `deadlines` does, so a page left open keeps no old offer. */
function useGiveBackDeadlines(deadlines: readonly string[]) {
  const [ticks, setTicks] = useState(0);
  const now = Date.now();
  const nextMs = Math.min(
    ...deadlines.map((at) => Date.parse(at)).filter((at) => at > now),
  );
  useEffect(() => {
    if (!Number.isFinite(nextMs)) return;
    const timer = setTimeout(
      () => setTicks((n) => n + 1),
      Math.max(0, nextMs - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [nextMs, ticks]);
  return (until: string | null | undefined) =>
    !!until && Date.parse(until) <= now;
}

/**
 * "Move this session" on a sold class. The host picks its new time, may add
 * other sessions to the same move, and reads what changes before saving; a learner who bought before the move sees the
 * old time and may take that session's share back until it starts. A date the host added says so, and a learner who may
 * give it back does it here until the deadline of its notice.
 */
export function useClassSessionMoves({
  appointmentId,
  classId,
  expertProfileId,
  sessions,
  role,
  liveSeats,
  schedulingZone,
  ownHoursOnly,
  onChanged,
}: Readonly<{
  appointmentId: string;
  /** Null for any booking that is not a class, which turns the hook off. */
  classId: string | null;
  expertProfileId: string | null;
  sessions: ClassSessionRow[];
  role: "expert" | "learner";
  /** With no live learner seat the class is planned again with Set times instead. */
  liveSeats: number;
  schedulingZone: string | null;
  /** Set when someone other than the host moves it. */
  ownHoursOnly?: true;
  onChanged: () => void;
}>): {
  rowActions: (occurrenceId: string) => SessionRowAction[];
  /** "Moved from …" on a session the host moved, "New date" on one they added. */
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
  /** The sessions in this move, each with its new time once picked. */
  const [chosen, setChosen] = useState<
    { id: string; to: SingleTimeValue | null }[]
  >([]);
  const [pending, setPending] = useState<PendingConfirm | null>(null);
  const url = `/api/appointments/${appointmentId}/move-sessions`;
  const queryKey = ["class-moved-sessions", appointmentId];
  const moved = useQuery({
    queryKey,
    enabled: classId !== null,
    queryFn: async () => {
      const response = await fetchWithIdentity(url);
      if (!response.ok) throw new Error("Couldn't load the moved sessions.");
      const changed = ChangedSessionsSchema.parse(await response.json());
      return [...changed.sessions, ...changed.added];
    },
  });
  const movedById = new Map(
    moved.data?.flatMap((m) =>
      "movedFrom" in m ? [[m.occurrenceId, m] as const] : [],
    ),
  );
  const addedById = new Map(
    moved.data?.flatMap((a) =>
      "outsideUsualDays" in a ? [[a.occurrenceId, a] as const] : [],
    ),
  );
  const isPastGiveBack = useGiveBackDeadlines(
    [...addedById.values()].flatMap((a) =>
      a.share && !a.share.taken && a.giveBackUntil ? [a.giveBackUntil] : [],
    ),
  );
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
    setChosen([]);
  };

  const move = useMutation({
    mutationFn: async (moves: { occurrenceId: string; startsAt: string }[]) => {
      const body = { moves };
      return MoveAnswerSchema.parse(
        await postSessionAction(url, body, { "Idempotency-Key": keyFor(body) }),
      );
    },
    onSuccess: ({ attendeesWithClash: busy }, moves) => {
      close();
      toast({
        title: `${moves.length === 1 ? "Session" : `${moves.length} sessions`} moved. Learners have been told.`,
        ...(busy > 0
          ? {
              description: `${busy === 1 ? "1 learner already has" : `${busy} learners already have`} another session ${moves.length === 1 ? "then" : "at a new time"}.`,
            }
          : {}),
      });
      changed();
    },
    onError: (error: Error, moves) => {
      failed(
        moves.length === 1
          ? "Couldn't move this session"
          : "Couldn't move these sessions",
      )(error);
      // The picker was read before whatever the server refused.
      void invalidateAvailability(queryClient, expertProfileId ?? undefined);
    },
  });
  const giveUp = useMutation({
    mutationFn: ({ id, share }: { id: string; share: Share; done: string }) =>
      postSessionAction(
        `/api/appointments/${appointmentId}/occurrences/${id}/give-up`,
        {
          amountPaise: share.amountPaise,
          ...(share.cancelledPaise && {
            cancelledPaise: share.cancelledPaise,
          }),
          credit: share.credit,
        },
      ),
    onSuccess: (_answer, { done }) => {
      toast({ title: done });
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
        onSelect: () => {
          setChosen([{ id: s.id, to: null }]);
          setMovingId(s.id);
        },
      },
    ];
  };
  const learnerActions = (s: ClassSessionRow): SessionRowAction[] => {
    const added = addedById.get(s.id);
    const share = movedById.get(s.id)?.share ?? added?.share;
    if (!share || share.taken) return [];
    // A session also moved keeps the move's own right, which lasts until it starts.
    if (!movedById.get(s.id)?.share && isPastGiveBack(added?.giveBackUntil)) {
      return [];
    }
    const { label, done, ...dialog } = shareOffer(
      share,
      when(s.startsAt),
      added?.giveBackUntil && !movedById.has(s.id)
        ? when(added.giveBackUntil)
        : "the session starts",
    );
    return [
      {
        key: "give-up-session",
        label,
        disabled: giveUp.isPending,
        onSelect: () =>
          setPending({
            ...dialog,
            onConfirm: () => giveUp.mutate({ id: s.id, share, done }),
          }),
      },
    ];
  };
  const rowActions = (occurrenceId: string): SessionRowAction[] => {
    const session = upcoming.find((s) => s.id === occurrenceId);
    if (!session) return [];
    return role === "expert" ? hostActions(session) : learnerActions(session);
  };
  const addedNote = (occurrenceId: string): string | null => {
    const row = addedById.get(occurrenceId);
    if (!row) return null;
    const taken = row.share?.taken;
    return [
      "New date",
      ...(row.outsideUsualDays ? ["not one of the class's usual days"] : []),
      ...(row.share && taken ? [takenNote({ ...row.share, taken })] : []),
      ...(row.share &&
      !taken &&
      row.giveBackUntil &&
      !isPastGiveBack(row.giveBackUntil)
        ? [`you can give it back until ${when(row.giveBackUntil)}`]
        : []),
    ].join(" · ");
  };
  const rowNote = (occurrenceId: string): string | null => {
    const row = movedById.get(occurrenceId);
    if (!row) return addedNote(occurrenceId);
    const from = `Moved from ${when(row.movedFrom)}`;
    const taken = row.share?.taken;
    return row.share && taken
      ? `${from} · ${takenNote({ ...row.share, taken })}`
      : from;
  };

  const session = upcoming.find((s) => s.id === movingId);
  const picked = chosen.find((c) => c.id === movingId)?.to ?? null;
  // The rest of the class: a session in this move counts at its new time only.
  const others = useMemo(
    () =>
      sessions.flatMap((s) => {
        if (s.id === movingId || !holdsItsDay(s)) return [];
        const move = chosen.find((c) => c.id === s.id);
        if (!move) return [s];
        return move.to ? [{ ...s, ...move.to }] : [];
      }),
    [sessions, movingId, chosen],
  );
  const staying = useMemo(
    () =>
      others.map((s) => {
        const startMs = toDate(s.startsAt).getTime();
        return { startMs, endMs: startMs + sessionMinutesOf(s) * 60_000 };
      }),
    [others],
  );
  const fullDays = useMemo(
    () =>
      schedulingZone
        ? { zone: schedulingZone, days: fullClassDays(others, schedulingZone) }
        : undefined,
    [others, schedulingZone],
  );
  const stayingAhead = upcoming.length - chosen.length;
  const ready = chosen.every((c) => c.to);
  const addable =
    ready && chosen.length < MOVES_SHOWN
      ? upcoming.filter(
          (s) => !blockedBecause(s) && !chosen.some((c) => c.id === s.id),
        )
      : [];
  const sessionOf = (id: string) => upcoming.find((s) => s.id === id);
  const keep = (id: string) => {
    const left = chosen.filter((c) => c.id !== id);
    setChosen(left);
    if (id === movingId) setMovingId(left[left.length - 1]?.id ?? null);
  };
  const moveLabel =
    chosen.length > 1 ? `Move ${chosen.length} sessions` : "Move this session";
  return {
    rowActions,
    rowNote,
    problem: moved.isError ? (
      <div
        role="alert"
        className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-muted/40 p-3 text-sm"
      >
        <p>
          {role === "expert"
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
                <DialogTitle>{moveLabel}</DialogTitle>
                <DialogDescription>
                  Session {session.ordinal} is on {when(session.startsAt)}. Pick
                  one new time at least 24 hours away. A session can be moved
                  once.
                </DialogDescription>
              </DialogHeader>
              <DialogBody className="space-y-4">
                {expertProfileId && (
                  <SingleTimePicker
                    key={session.id}
                    className="w-full"
                    expertId={expertProfileId}
                    zone={viewer.zone}
                    theme="light"
                    audience="host"
                    sessionMinutes={sessionMinutesOf(session)}
                    purpose="retime"
                    event={classId ? { classId, moving: true } : undefined}
                    fullDays={fullDays}
                    staying={staying}
                    {...(ownHoursOnly && { ownHoursOnly })}
                    value={picked}
                    onChange={(to) =>
                      setChosen((all) =>
                        all.map((c) =>
                          c.id === session.id ? { ...c, to } : c,
                        ),
                      )
                    }
                  />
                )}
                {chosen.some((c) => c.to) && (
                  <div
                    role="status"
                    className="space-y-1 rounded-xl border border-border bg-muted/40 p-3 text-sm"
                  >
                    {chosen.map(({ id, to }) => {
                      const from = sessionOf(id);
                      return (
                        from && (
                          <div
                            key={id}
                            className="flex items-center justify-between gap-2"
                          >
                            <p className="font-medium tabular-nums">
                              {when(from.startsAt)} →{" "}
                              {to ? when(to.startsAt) : "pick a new time"}
                            </p>
                            {chosen.length > 1 && (
                              <Button
                                variant="ghost"
                                size="sm"
                                aria-label={`Keep session ${from.ordinal} where it is`}
                                onClick={() => keep(id)}
                              >
                                Remove
                              </Button>
                            )}
                          </div>
                        )
                      );
                    })}
                    <p className="text-muted-foreground">
                      {stayingAhead === 0
                        ? "No other session changes."
                        : `The other ${stayingAhead === 1 ? "upcoming session keeps its time" : `${stayingAhead} upcoming sessions keep their times`}.`}
                    </p>
                    <p className="text-muted-foreground">
                      Learners are told now. Anyone who can&apos;t make it may
                      keep their seat and take{" "}
                      {chosen.length > 1 ? "that" : "this"} session&apos;s share
                      back until it starts.
                    </p>
                  </div>
                )}
                {addable.length > 0 && (
                  <Select
                    value=""
                    onValueChange={(id) => {
                      setChosen((all) => [...all, { id, to: null }]);
                      setMovingId(id);
                    }}
                  >
                    <SelectTrigger
                      className="w-full"
                      aria-label="Move another session too"
                    >
                      <SelectValue placeholder="Move another session too" />
                    </SelectTrigger>
                    <SelectContent>
                      {addable.map((s) => (
                        <SelectItem key={s.id} value={s.id}>
                          {`Session ${s.ordinal} · ${when(s.startsAt)}`}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )}
              </DialogBody>
              <DialogFooter>
                <Button variant="outline" onClick={close}>
                  Not now
                </Button>
                <Button
                  disabled={!ready || move.isPending}
                  onClick={() =>
                    move.mutate(
                      chosen.flatMap(({ id, to }) =>
                        to ? [{ occurrenceId: id, startsAt: to.startsAt }] : [],
                      ),
                    )
                  }
                >
                  {moveLabel}
                </Button>
              </DialogFooter>
            </DialogContent>
          )}
        </Dialog>
      </>
    ),
  };
}
