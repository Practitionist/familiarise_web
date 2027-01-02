"use client";

import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { CalendarPlus } from "lucide-react";
import { z } from "zod";

import { ClassPatternScheduler } from "@/components/scheduling/ClassPatternScheduler";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { fetchWithIdentity } from "@/lib/auth/identity-header";

const DatesToAddSchema = z.object({
  undated: z.number().int().nonnegative(),
  sessionMinutes: z.number().int().positive(),
  schedulingTimezone: z.string(),
  endsAt: z.string().nullable(),
  usualTimes: z.array(
    z.object({ weekday: z.number(), startMinutes: z.number() }),
  ),
  datedStarts: z.array(z.string()),
});

interface AddClassDatesProps {
  appointmentId: string;
  classId: string;
  expertProfileId: string;
  sessionsPerWeek: number;
  /** Set when someone other than the host adds them. */
  ownHoursOnly?: boolean;
  onAdded: () => void;
}

/**
 * "Add dates" for the host of a sold class with sessions that have no date yet:
 * the weekly pattern, opened on the days the class promised. Learners are told at once.
 */
export function AddClassDatesButton({
  onAdded,
  ...form
}: Readonly<AddClassDatesProps>) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={() => setOpen(true)}
      >
        <CalendarPlus className="mr-2 h-4 w-4" aria-hidden />
        Add dates
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-h-[90vh] max-w-3xl grid-cols-[minmax(0,1fr)] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Add dates to this class</DialogTitle>
            <DialogDescription>
              Each date is at least 7 days away. Learners are told at once. For
              48 hours they may give back a session they are already busy for,
              or one that is not on the class&apos;s usual days, and its share
              is refunded.
            </DialogDescription>
          </DialogHeader>
          <AddDatesForm
            {...form}
            onAdded={() => {
              setOpen(false);
              onAdded();
            }}
          />
        </DialogContent>
      </Dialog>
    </>
  );
}

/** Mounted with the dialog and never cached, so each opening starts from the dates the class has then. */
function AddDatesForm({
  appointmentId,
  classId,
  expertProfileId,
  sessionsPerWeek,
  ownHoursOnly,
  onAdded,
}: Readonly<AddClassDatesProps>) {
  const url = `/api/appointments/${appointmentId}/add-sessions`;
  const { data, error, isPending, isError } = useQuery({
    queryKey: ["class-dates-to-add", appointmentId],
    staleTime: 0,
    gcTime: 0,
    queryFn: async () => {
      const response = await fetchWithIdentity(url);
      if (!response.ok) throw new Error("Couldn't load the class's dates.");
      return DatesToAddSchema.parse(await response.json());
    },
  });
  if (isPending) {
    return <p className="text-sm text-muted-foreground">Loading dates…</p>;
  }
  if (isError) {
    return (
      <p role="alert" className="text-sm text-destructive">
        {error.message}
      </p>
    );
  }
  if (data.undated === 0) {
    return (
      <p className="text-sm">Every session you sold has a date already.</p>
    );
  }
  return (
    <ClassPatternScheduler
      mode="add"
      appointmentId={appointmentId}
      classId={classId}
      expertId={expertProfileId}
      zone={data.schedulingTimezone}
      sessionMinutes={data.sessionMinutes}
      totalSessions={data.undated}
      sessionsPerWeek={sessionsPerWeek}
      hasSessions
      keptStarts={data.datedStarts}
      promisedRows={data.usualTimes}
      period={data.endsAt ? { end: new Date(data.endsAt) } : undefined}
      ownHoursOnly={ownHoursOnly}
      onSaved={onAdded}
    />
  );
}
