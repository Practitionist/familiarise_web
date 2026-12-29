"use client";

import { useMutation } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";

import { useToast } from "@/hooks/use-toast";
import {
  DROP_BLOCK_COPY,
  dropBlock,
  dropConfirmCopy,
  dropConfirmWith,
  dropStrike,
  FREE_DROPS,
} from "@/lib/booking/session-drop-rules";
import {
  dropRequest,
  PlanSessionRequestError,
  postPlanSession,
  upcomingPlanSessions,
  type PlanSessionRow,
} from "@/lib/booking/plan-session-request";

import {
  SessionConfirmDialog,
  type PendingConfirm,
} from "./SessionConfirmDialog";
import type { SessionRowAction } from "./SessionSchedule";

/**
 * The plan expert's "I can't make this session" on each upcoming session row.
 * A blocked drop stays in the menu with the reason under it; the confirm says
 * what happens, and names the strike the drop carries.
 */
export function useMentorshipDropActions({
  appointmentId,
  sessions,
  sessionsDropped,
  rescheduleOpen,
  onChanged,
  enabled,
}: Readonly<{
  appointmentId: string;
  sessions: PlanSessionRow[];
  sessionsDropped: number;
  rescheduleOpen: boolean;
  onChanged: () => void;
  /** False for anyone but the expert of a live plan. */
  enabled: boolean;
}>): {
  rowActions: (occurrenceId: string) => SessionRowAction[];
  footnote: ReactNode;
  dialog: ReactNode;
} {
  const { toast } = useToast();
  const [pending, setPending] = useState<PendingConfirm | null>(null);
  // The server's warning for a session whose drop carries a strike this browser did not know of.
  const [strikeNamed, setStrikeNamed] = useState<ReadonlyMap<string, string>>(
    () => new Map(),
  );
  const confirmDrop = (
    occurrenceId: string,
    body: string,
    acceptsStrike: boolean,
  ) =>
    setPending({
      title: "Drop this session?",
      body,
      confirmLabel: "Drop session",
      onConfirm: () => drop.mutate({ occurrenceId, acceptsStrike }),
    });
  const askToDrop = (session: PlanSessionRow) => {
    const named = strikeNamed.get(session.id);
    if (named) return confirmDrop(session.id, dropConfirmWith(named), true);
    const strike = dropStrike({
      startsAt: session.startsAt,
      now: new Date(),
      sessionsDropped,
    });
    confirmDrop(session.id, dropConfirmCopy(strike), strike !== null);
  };
  const drop = useMutation({
    mutationFn: (args: { occurrenceId: string; acceptsStrike: boolean }) =>
      postPlanSession(
        dropRequest(appointmentId, args.occurrenceId, args.acceptsStrike),
      ),
    onSuccess: () => {
      toast({
        title: "Session dropped",
        description:
          "It went back to the learner's plan and the plan runs 7 days longer. The learner has been told.",
      });
      onChanged();
    },
    onError: (error: Error, args) => {
      // The confirm named no strike but the server says it is due: ask again, never retry on our own.
      if (
        error instanceof PlanSessionRequestError &&
        error.code === "SESSION_DROP_STRIKE_UNCONFIRMED"
      ) {
        setStrikeNamed((known) =>
          new Map(known).set(args.occurrenceId, error.message),
        );
        confirmDrop(args.occurrenceId, dropConfirmWith(error.message), true);
        return;
      }
      toast({
        title: "Not dropped",
        description: error.message,
        variant: "destructive",
      });
    },
  });
  const dialog = (
    <SessionConfirmDialog pending={pending} onClose={() => setPending(null)} />
  );

  const now = new Date();
  const upcoming = upcomingPlanSessions(enabled ? sessions : [], now);
  if (upcoming.size === 0) {
    return { rowActions: () => [], footnote: null, dialog };
  }

  const rowActions = (occurrenceId: string): SessionRowAction[] => {
    const s = upcoming.get(occurrenceId);
    if (!s) return [];
    const block = dropBlock({
      startsAt: s.startsAt,
      now,
      rescheduleOpen,
    });
    return [
      {
        key: "drop-session",
        label: "I can't make this session",
        disabled: !!block || drop.isPending,
        blockedBecause: block ? DROP_BLOCK_COPY[block] : undefined,
        onSelect: () => askToDrop(s),
      },
    ];
  };

  return {
    rowActions,
    dialog,
    footnote: (
      <p className="text-xs text-muted-foreground">
        Can&apos;t make a session? Drop it from its menu and it goes back to the
        learner&apos;s plan. After {FREE_DROPS} drops of a plan, each one adds a
        strike ({sessionsDropped} so far).
      </p>
    ),
  };
}
