"use client";

import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { CalendarClock } from "lucide-react";
import { z } from "zod";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { ClassPatternScheduler } from "@/components/scheduling/ClassPatternScheduler";

const MovableSchema = z.object({
  count: z.number().int().nonnegative(),
  sessionMinutes: z.number().int().positive(),
  firstStartsAt: z.string().nullable(),
  movesLeft: z.number().int().nonnegative(),
});

/**
 * "Move" for a sold class's host: a new weekly pattern for
 * every session at least 24 hours away, moved in one step. Learners are told
 * and may leave with a full refund for a while; nobody's sessions are
 * cancelled, so no miss is recorded.
 */
export function ClassSeriesRetimeButton({
  appointmentId,
  classId,
  expertProfileId,
  schedulingTimezone,
  sessionsPerWeek,
  ownHoursOnly,
  onMoved,
}: Readonly<{
  appointmentId: string;
  classId: string;
  expertProfileId: string;
  /** The class's own zone: its weekly pattern is wall-clock time there. */
  schedulingTimezone: string;
  sessionsPerWeek: number;
  /** Set when someone other than the host moves it. */
  ownHoursOnly?: boolean;
  onMoved: () => void;
}>) {
  const [open, setOpen] = useState(false);
  const movable = useQuery({
    queryKey: ["class-series-movable", appointmentId],
    enabled: open,
    staleTime: 0,
    queryFn: async () => {
      const response = await fetch(
        `/api/appointments/${appointmentId}/retime-series`,
      );
      if (!response.ok) throw new Error("Couldn't load the class sessions.");
      return MovableSchema.parse(await response.json());
    },
  });

  const movesLeft = (movable.data?.movesLeft ?? 0) > 0;
  return (
    <>
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={() => setOpen(true)}
      >
        <CalendarClock className="mr-2 h-4 w-4" />
        Move
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-h-[90vh] max-w-3xl grid-cols-[minmax(0,1fr)] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Move the upcoming sessions</DialogTitle>
            <DialogDescription>
              Pick a new weekly pattern. Every session at least 24 hours away
              moves to it; anything sooner keeps its time. Learners are told,
              keep their seats, and anyone who can&apos;t make the new times can
              leave with a full refund. To move only some, use Move this session
              beside one of them and add the others there.
            </DialogDescription>
          </DialogHeader>
          {movable.isPending && (
            <p className="text-sm text-muted-foreground">Loading sessions…</p>
          )}
          {movable.isError && (
            <p className="text-sm text-destructive">{movable.error.message}</p>
          )}
          {movable.data?.movesLeft === 0 && (
            <p className="text-sm">
              The series was already moved twice, the most a sold class can
              move. Cancel the class instead, and learners are refunded for the
              sessions not held yet.
            </p>
          )}
          {movable.data?.movesLeft === 1 && (
            <p className="text-sm text-muted-foreground">
              A sold class moves at most twice. This is the last time you can
              move them.
            </p>
          )}
          {movable.data && movesLeft && movable.data.count === 0 && (
            <p className="text-sm text-muted-foreground">
              No session is at least 24 hours away. Cancel a session and
              schedule a make-up instead.
            </p>
          )}
          {movable.data && movesLeft && movable.data.count > 0 && (
            <ClassPatternScheduler
              mode="retime"
              appointmentId={appointmentId}
              classId={classId}
              expertId={expertProfileId}
              zone={schedulingTimezone}
              sessionMinutes={movable.data.sessionMinutes}
              totalSessions={movable.data.count}
              sessionsPerWeek={sessionsPerWeek}
              hasSessions
              ownHoursOnly={ownHoursOnly}
              onSaved={() => {
                setOpen(false);
                onMoved();
              }}
            />
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
