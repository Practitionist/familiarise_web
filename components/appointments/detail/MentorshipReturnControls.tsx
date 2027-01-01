"use client";

import { useMutation } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";

import { useToast } from "@/hooks/use-toast";
import {
  RETURN_BLOCK_COPY,
  RETURN_CAP,
  RETURN_CONFIRM_COPY,
  returnBlock,
} from "@/lib/booking/session-return-rules";
import { useViewerZone } from "@/lib/time/use-viewer-zone";
import { lastInstantBefore } from "@/lib/booking/entitlement";
import { formatForViewer } from "@/lib/time/viewer-zone";
import {
  planSessionRequest,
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
 * D8 — the learner's "Return to plan" on each upcoming mentorship session,
 * offered on that session's row. A blocked return stays in the menu with the
 * reason under it; the confirm states the rule before anything moves, and
 * the footnote names the rule and how many returns are left.
 */
/** What the plan's later end did to the learner's renewal of it. */
const RENEWAL_AFTER_RETURN = {
  moved: " Your renewal starts after that.",
  extended: " The sessions set in your renewal stay, and it ends later too.",
};

export function useMentorshipReturnActions({
  appointmentId,
  sessions,
  sessionsReturned,
  rescheduleOpen,
  onChanged,
  enabled,
}: Readonly<{
  appointmentId: string;
  sessions: PlanSessionRow[];
  sessionsReturned: number;
  rescheduleOpen: boolean;
  onChanged: () => void;
  /** False for anyone but the paying learner of a live plan. */
  enabled: boolean;
}>): {
  rowActions: (occurrenceId: string) => SessionRowAction[];
  footnote: ReactNode;
  dialog: ReactNode;
} {
  const { toast } = useToast();
  const viewer = useViewerZone();
  const [pending, setPending] = useState<PendingConfirm | null>(null);
  const giveBack = useMutation({
    mutationFn: (occurrenceId: string) =>
      postPlanSession(
        planSessionRequest(appointmentId, occurrenceId, "return", {}),
      ),
    onSuccess: ({ planEndsAt, renewal }) => {
      const told = "Your expert has been told, so a new time can be booked.";
      const after = renewal ? RENEWAL_AFTER_RETURN[renewal.kind] : "";
      toast({
        title: "Session returned to your plan",
        description: planEndsAt
          ? `Your plan now runs until ${formatForViewer(lastInstantBefore(new Date(planEndsAt)), viewer, "EEE d MMM")}.${after} ${told}`
          : told,
      });
      onChanged();
    },
    onError: (error: Error) =>
      toast({
        title: "Not returned",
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
    const block = returnBlock({
      startsAt: s.startsAt,
      now,
      sessionsReturned,
      rescheduleOpen,
    });
    return [
      {
        key: "return-to-plan",
        label: "Return to plan",
        disabled: !!block || giveBack.isPending,
        blockedBecause: block ? RETURN_BLOCK_COPY[block] : undefined,
        onSelect: () =>
          setPending({
            title: "Return this session to your plan?",
            body: RETURN_CONFIRM_COPY,
            confirmLabel: "Return to plan",
            onConfirm: () => giveBack.mutate(s.id),
          }),
      },
    ];
  };

  return {
    rowActions,
    dialog,
    footnote: (
      <p className="text-xs text-muted-foreground">
        Can&apos;t make a session? Return it to your plan at least 24 hours
        ahead from its menu ({sessionsReturned} of {RETURN_CAP} returns used).
      </p>
    ),
  };
}
