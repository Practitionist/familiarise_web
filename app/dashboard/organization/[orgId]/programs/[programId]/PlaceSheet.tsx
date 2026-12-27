"use client";

/** One person's place: their use, its dates and the sessions it counted. */
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";

import { ErrorState } from "@/components/dashboard/ErrorState";
import { TextField, TwoFields } from "@/components/dashboard/form/fields";
import { PanelSkeleton } from "@/components/dashboard/PanelSkeleton";
import { UsageMeter } from "@/components/dashboard/UsageMeter";
import { Button } from "@/components/ui/button";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { useToast } from "@/hooks/use-toast";
import {
  dayKey,
  dayStart,
  longDay,
  rupees,
} from "@/lib/dashboard/org-commerce/days";
import { refusalText, sendJson } from "@/lib/dashboard/org-commerce/request";
import {
  fetchCountedSessions,
  hasStarted,
  isDeletable,
  type Assignment,
  type ProgramDetail,
} from "../program-api";
import { endPlaceLabel } from "../program-words";
import { meterOf, nameOf } from "./ProgramPeople";

export function PlaceSheet({
  url,
  orgId,
  program,
  assignment,
  canChangeDates,
  canTakeOff,
  onTakeOff,
  onClose,
  onChanged,
}: Readonly<{
  url: string;
  orgId: string;
  program: ProgramDetail;
  assignment: Assignment;
  canChangeDates: boolean;
  canTakeOff: boolean;
  onTakeOff: () => void;
  onClose: () => void;
  onChanged: () => unknown;
}>) {
  const { toast } = useToast();
  const [from, setFrom] = useState(dayKey(assignment.periodStart));
  const [until, setUntil] = useState(dayKey(assignment.periodEnd));
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const sessions = useQuery({
    queryKey: ["org-programs", orgId, program.id, "place", assignment.id],
    queryFn: () => fetchCountedSessions(orgId, program.id, assignment.id),
  });

  // A per-person licence bills the days a place was held, so they can't be dropped.
  const startFixed = program.billedPerPerson && hasStarted(assignment);

  const save = async () => {
    // Only a day that was changed is sent; an untouched one keeps its stored time.
    const changed: { periodStart?: string; periodEnd?: string } = {};
    const start = dayStart(from);
    const end = dayStart(until);
    if (!start || !end || until <= from) {
      setError("The last day must be after the first.");
      return;
    }
    if (from !== dayKey(assignment.periodStart)) {
      changed.periodStart = start.toISOString();
    }
    if (until !== dayKey(assignment.periodEnd)) {
      changed.periodEnd = end.toISOString();
    }
    if (!changed.periodStart && !changed.periodEnd) return onClose();
    setSaving(true);
    setError(null);
    try {
      await sendJson(url, "PATCH", changed);
      await onChanged();
      toast({ title: "Dates saved." });
      onClose();
    } catch (error_) {
      setError(refusalText(error_));
      setSaving(false);
    }
  };

  return (
    <Sheet open onOpenChange={(open) => !open && onClose()}>
      <SheetContent className="flex w-full flex-col gap-0 overflow-y-auto p-0 sm:max-w-xl">
        <SheetHeader className="border-b border-border px-5 py-4 pr-12 text-left">
          <SheetTitle className="text-base">{nameOf(assignment)}</SheetTitle>
          <SheetDescription>{program.name}</SheetDescription>
        </SheetHeader>
        <div className="space-y-4 p-5">
          <div className="max-w-sm [&>span]:sm:w-full">
            <UsageMeter {...meterOf(assignment, program)} />
          </div>
          {canChangeDates ? (
            <>
              <TwoFields>
                <TextField
                  label="From"
                  type="date"
                  value={from}
                  onChange={setFrom}
                  disabled={startFixed}
                  hint={startFixed && "It has started, so this day stays."}
                />
                <TextField
                  label="Until"
                  type="date"
                  value={until}
                  onChange={setUntil}
                />
              </TwoFields>
              {error && (
                <p role="alert" className="text-sm text-destructive">
                  {error}
                </p>
              )}
              <Button
                variant="outline"
                className="min-h-10"
                disabled={saving}
                onClick={() => void save()}
              >
                Save dates
              </Button>
            </>
          ) : (
            <p className="text-sm text-muted-foreground">
              {longDay(assignment.periodStart)} to{" "}
              {longDay(assignment.periodEnd)}. Only an owner or maintainer can
              change the dates of a place that is still running.
            </p>
          )}
        </div>
        <h3 className="border-y border-border bg-muted/50 px-5 py-2 text-[13px] font-medium text-muted-foreground">
          Sessions counted
        </h3>
        {sessions.isError ? (
          <ErrorState
            title="Couldn’t load the sessions"
            onRetry={() => void sessions.refetch()}
          />
        ) : !sessions.data ? (
          <PanelSkeleton />
        ) : sessions.data.length === 0 ? (
          <p className="px-5 py-4 text-sm text-muted-foreground">
            Sessions booked on this place are listed here.
          </p>
        ) : (
          <ul className="divide-y divide-border">
            {sessions.data.map((s) => (
              <li key={s.id} className="flex justify-between gap-3 px-5 py-3">
                <div className="min-w-0">
                  <p className="text-sm font-medium">
                    Booked {longDay(s.createdAt)}
                  </p>
                  <p className="text-[13px] text-muted-foreground">
                    {s.engagementsConsumed === 1
                      ? "1 session"
                      : `${s.engagementsConsumed} sessions`}
                    {s.wasOverage && ", extra"}
                    {s.reversedAt && ", given back"}
                  </p>
                </div>
                {s.priceAtBookingPaise !== undefined && (
                  <span className="shrink-0 text-sm tabular-nums">
                    {rupees(s.priceAtBookingPaise)}
                  </span>
                )}
              </li>
            ))}
          </ul>
        )}
        {sessions.data?.length === 50 && (
          <p className="px-5 py-3 text-[13px] text-muted-foreground">
            The latest 50 are shown.
          </p>
        )}
        {canTakeOff && (
          <div className="mt-auto border-t border-border px-5 py-3">
            <Button variant="outline" className="min-h-10" onClick={onTakeOff}>
              {endPlaceLabel(isDeletable(assignment))}
            </Button>
          </div>
        )}
      </SheetContent>
    </Sheet>
  );
}
