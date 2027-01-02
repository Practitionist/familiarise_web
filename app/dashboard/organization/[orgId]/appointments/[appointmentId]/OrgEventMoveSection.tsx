"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { CalendarClock } from "lucide-react";

import { useExpertEventActions } from "@/app/dashboard/expert/[expertId]/(features)/appointments/components/useExpertEventActions";
import { AddClassDatesButton } from "@/components/appointments/detail/AddClassDatesButton";
import { ClassSeriesRetimeButton } from "@/components/appointments/detail/ClassSeriesRetimeButton";
import { useClassSessionMoves } from "@/components/appointments/detail/ClassSessionMove";
import { RetimeDialog } from "@/components/appointments/RetimeDialog";
import { Section } from "@/components/dashboard/Section";
import { Button } from "@/components/ui/button";
import type { OrgEventMove } from "@/lib/appointments/org-event-move";
import { useViewerZone } from "@/lib/time/use-viewer-zone";
import { formatForViewer } from "@/lib/time/viewer-zone";

interface MoveProps<Move extends OrgEventMove = OrgEventMove> {
  move: Move;
  appointmentId: string;
  expertProfileId: string;
  title: string;
}

function BlockedMove({ reason }: Readonly<{ reason: string }>) {
  return (
    <div className="space-y-1">
      <Button
        variant="outline"
        size="sm"
        disabled
        aria-describedby="move-blocked"
      >
        Move
      </Button>
      <p id="move-blocked" className="text-xs text-muted-foreground">
        {reason}
      </p>
    </div>
  );
}

function WebinarMove({
  move,
  appointmentId,
  expertProfileId,
  title,
}: Readonly<MoveProps<Extract<OrgEventMove, { kind: "WEBINAR" }>>>) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const { handleRetime, isLoading } = useExpertEventActions({
    expertId: expertProfileId,
    appointmentId,
    rawOccurrences: [],
    title,
    type: "Webinar",
  });
  return (
    <>
      <Button variant="outline" size="sm" onClick={() => setOpen(true)}>
        <CalendarClock className="mr-2 h-4 w-4" aria-hidden />
        {move.newDate ? "Set a new date" : "Move"}
      </Button>
      <RetimeDialog
        isOpen={open}
        onConfirm={async (startsAt) => {
          const moved = await handleRetime(startsAt);
          if (moved) {
            setOpen(false);
            router.refresh();
          }
          return moved;
        }}
        onCancel={() => setOpen(false)}
        title={title}
        expertId={expertProfileId}
        sessionMinutes={move.sessionMinutes}
        webinarId={move.webinarId}
        appointmentId={appointmentId}
        ownHoursOnly
        newDate={move.newDate}
        isLoading={isLoading}
      />
    </>
  );
}

function ClassMove({
  move,
  appointmentId,
  expertProfileId,
}: Readonly<MoveProps<Extract<OrgEventMove, { kind: "CLASS" }>>>) {
  const router = useRouter();
  const viewer = useViewerZone();
  const moves = useClassSessionMoves({
    appointmentId,
    classId: move.classId,
    expertProfileId,
    sessions: move.sessions,
    role: "expert",
    liveSeats: move.liveSeats,
    schedulingZone: move.schedulingTimezone,
    ownHoursOnly: true,
    onChanged: () => router.refresh(),
  });
  const rows = move.sessions.flatMap((session) => {
    const actions = moves.rowActions(session.id);
    return actions.length > 0 ? [{ session, actions }] : [];
  });
  return (
    <div className="space-y-3">
      {move.blockedBecause ? (
        <BlockedMove reason={move.blockedBecause} />
      ) : (
        <ClassSeriesRetimeButton
          appointmentId={appointmentId}
          classId={move.classId}
          expertProfileId={expertProfileId}
          schedulingTimezone={move.schedulingTimezone}
          sessionsPerWeek={move.sessionsPerWeek}
          ownHoursOnly
          onMoved={() => router.refresh()}
        />
      )}
      {move.undated > 0 && (
        <AddClassDatesButton
          appointmentId={appointmentId}
          classId={move.classId}
          expertProfileId={expertProfileId}
          sessionsPerWeek={move.sessionsPerWeek}
          ownHoursOnly
          onAdded={() => router.refresh()}
        />
      )}
      {moves.problem}
      <ul className="divide-y divide-border">
        {rows.map(({ session, actions }) => (
          <li
            key={session.id}
            className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm"
          >
            <span>
              Session {session.ordinal} ·{" "}
              {formatForViewer(
                new Date(session.startsAt),
                viewer,
                "EEE d MMM, h:mm a",
              )}
              {moves.rowNote(session.id) && (
                <span className="block text-xs text-muted-foreground">
                  {moves.rowNote(session.id)}
                </span>
              )}
            </span>
            {actions.map((action) => (
              <span key={action.key} className="flex items-center gap-2">
                {action.blockedBecause && (
                  <span className="text-xs text-muted-foreground">
                    {action.blockedBecause}
                  </span>
                )}
                <Button
                  variant="outline"
                  size="sm"
                  disabled={action.disabled}
                  onClick={action.onSelect}
                >
                  {action.label}
                </Button>
              </span>
            ))}
          </li>
        ))}
      </ul>
      {moves.dialog}
    </div>
  );
}

/**
 * "Move" for the organisation that owns a sold webinar or class: the host's
 * own dialogs, on the booking page its operators have. Only the expert may go
 * outside their own hours, so these offer none.
 */
export function OrgEventMoveSection(props: Readonly<MoveProps>) {
  const { move } = props;
  return (
    <Section
      title={move.kind === "WEBINAR" && move.newDate ? "New date" : "Move"}
      variant="card"
    >
      {move.kind === "CLASS" ? (
        <ClassMove {...props} move={move} />
      ) : move.blockedBecause ? (
        <BlockedMove reason={move.blockedBecause} />
      ) : (
        <WebinarMove {...props} move={move} />
      )}
    </Section>
  );
}
