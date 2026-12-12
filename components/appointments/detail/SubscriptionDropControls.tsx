"use client";

import { useMutation } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";

import { useToast } from "@/hooks/use-toast";
import {
  DROP_BLOCK_COPY,
  DROP_CAP,
  dropBlock,
  dropConfirmCopy,
  dropRecordsStrike,
} from "@/lib/booking/session-drop-rules";
import { dropRequest } from "@/lib/booking/plan-session-request";

import {
  SessionConfirmDialog,
  type PendingConfirm,
} from "./SessionConfirmDialog";
import type { SessionRowAction } from "./SessionSchedule";
import {
  postPlanSession,
  upcomingPlanSessions,
  type PlanSessionRow,
} from "./SubscriptionReturnControls";

/**
 * The plan expert's "I can't make this session" on each upcoming session row.
 * A blocked drop stays in the menu with the reason under it; the confirm says
 * what happens, and inside 24 hours that a strike is recorded.
 */
export function useSubscriptionDropActions({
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
    onError: (error: Error) =>
      toast({
        title: "Not dropped",
        description: error.message,
        variant: "destructive",
      }),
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
      sessionsDropped,
      rescheduleOpen,
    });
    return [
      {
        key: "drop-session",
        label: "I can't make this session",
        disabled: !!block || drop.isPending,
        blockedBecause: block ? DROP_BLOCK_COPY[block] : undefined,
        onSelect: () => {
          const strike = dropRecordsStrike(s.startsAt, new Date());
          setPending({
            title: "Drop this session?",
            body: dropConfirmCopy(strike),
            confirmLabel: "Drop session",
            onConfirm: () =>
              drop.mutate({ occurrenceId: s.id, acceptsStrike: strike }),
          });
        },
      },
    ];
  };

  return {
    rowActions,
    dialog,
    footnote: (
      <p className="text-xs text-muted-foreground">
        Can&apos;t make a session? Drop it from its menu and it goes back to the
        learner&apos;s plan ({sessionsDropped} of {DROP_CAP} drops used).
      </p>
    ),
  };
}
