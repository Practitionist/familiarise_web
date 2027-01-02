"use client";

import { useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { X } from "lucide-react";

import { Button } from "@/components/ui/button";
import { toast } from "@/components/ui/use-toast";
import { classProgress, classRunLine } from "@/lib/appointments/class-progress";
import { fullClassDays, holdsItsDay } from "@/lib/booking/class-day-counts";
import { timingsSaved } from "@/lib/scheduling/allocationMessages";
import { AllocationService } from "@/lib/scheduling/allocationService";
import { pickLabel } from "@/lib/scheduling/day-list";
import { atomsOf } from "@/lib/scheduling/session-atoms";
import { invalidateAvailability } from "@/lib/scheduling/use-availability-window";
import { SingleTimePicker, type SingleTimeValue } from "./SingleTimePicker";
import type { TimePickerSubject } from "./time-picker-policy";

const spanOf = (startsAt: Date | string, minutes: number) => {
  const startMs = new Date(startsAt).getTime();
  return { startMs, endMs: startMs + minutes * 60_000 };
};

/**
 * "Set times" for a webinar or class on a screen too narrow for the week grid:
 * one time at a time. A class asks only for the sessions still missing; the
 * allocator adds a save of at most that many and keeps the scheduled ones.
 */
export function MobileSetTimes({
  subject,
  eventId,
  zone,
  onDone,
}: Readonly<{
  subject: TimePickerSubject;
  eventId: string;
  zone: string;
  onDone: () => void;
}>) {
  const queryClient = useQueryClient();
  const isClass = subject.eventType === "class";
  const sessionMinutes = Math.round(
    (subject.sessionDurationInHours ?? subject.durationInHours ?? 1) * 60,
  );
  const saved = useMemo(
    () => (isClass ? (subject.slots ?? []).filter(holdsItsDay) : []),
    [isClass, subject.slots],
  );
  const needed = isClass
    ? classProgress(subject.slots ?? [], subject.totalSessions ?? 0).toPlace
    : 1;

  const [picks, setPicks] = useState<SingleTimeValue[]>([]);
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  // One key per attempt: a retry after a lost answer replays the first save.
  const attemptKeyRef = useRef<string | null>(null);

  const choose = (next: SingleTimeValue[]) => {
    attemptKeyRef.current = null;
    setRefusal(null);
    setPicks(
      [...next].sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt)),
    );
  };

  const dayZone = subject.schedulingTimezone ?? zone;
  const fullDays = useMemo(
    () =>
      isClass
        ? {
            zone: dayZone,
            days: fullClassDays(
              [...saved, ...picks.map((p) => ({ id: p.startsAt, ...p }))],
              dayZone,
            ),
          }
        : undefined,
    [isClass, saved, picks, dayZone],
  );
  const staying = useMemo(
    () =>
      isClass
        ? [...saved, ...picks].map((s) => spanOf(s.startsAt, sessionMinutes))
        : undefined,
    [isClass, saved, picks, sessionMinutes],
  );

  const runLine = isClass
    ? classRunLine(
        [...saved, ...picks].map((session) => session.startsAt),
        dayZone,
      )
    : null;

  // A class with nothing scheduled yet is saved whole.
  const canSavePart = saved.length > 0;
  const missing = needed - picks.length;

  const save = async () => {
    setBusy(true);
    setRefusal(null);
    // Random v4, not newId(): an idempotency key.
    attemptKeyRef.current ??= globalThis.crypto.randomUUID();
    const response = await AllocationService.allocateSlots(
      subject.eventType,
      eventId,
      atomsOf(picks).map((atom) => ({
        startTime: new Date(atom.startsAt),
        endTime: new Date(atom.endsAt),
        isAvailable: true,
        isBooked: false,
      })),
      { idempotencyKey: attemptKeyRef.current, displayZone: zone },
    ).catch(() => null);
    setBusy(false);
    if (response?.success) {
      attemptKeyRef.current = null;
      toast(
        picks.length < needed
          ? {
              title: "Sessions scheduled",
              description: `${missing} more ${missing === 1 ? "session needs a time" : "sessions need times"} before the class can be sold.`,
            }
          : timingsSaved(response, { zone }),
      );
      onDone();
      return;
    }
    // Only a refusal is definite; a fault may have saved, so its retry replays the key.
    const status = response?.httpStatus ?? 500;
    if (status >= 400 && status < 500) attemptKeyRef.current = null;
    const taken = new Set(
      response?.takenSlotStarts?.map((start) => Date.parse(start)),
    );
    if (taken.size > 0) {
      setPicks((all) =>
        all.filter(
          (pick) =>
            !atomsOf([pick]).some((atom) =>
              taken.has(Date.parse(atom.startsAt)),
            ),
        ),
      );
    }
    setRefusal(
      response?.error ??
        "We couldn't reach the server. Check your connection and try again.",
    );
    void invalidateAvailability(queryClient, subject.expertProfileId);
  };

  const label =
    canSavePart && picks.length > 0 && missing > 0
      ? `Set ${picks.length} of ${needed}`
      : "Set times";

  if (needed === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        Every session of this class has a time. A new weekly pattern replaces
        them.
      </p>
    );
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto pb-4">
        {isClass && (
          <p aria-live="polite" className="text-sm text-muted-foreground">
            {`${picks.length} of ${needed} ${needed === 1 ? "time" : "times"} picked`}
          </p>
        )}
        {runLine && <p className="text-sm text-muted-foreground">{runLine}</p>}
        {isClass && picks.length > 0 && (
          <ul aria-label="Your times" className="space-y-1.5">
            {picks.map((pick) => (
              <li
                key={pick.startsAt}
                className="flex items-center justify-between gap-2 rounded-lg border px-3 py-1 text-sm"
              >
                <span>{pickLabel(pick, zone)}</span>
                <button
                  type="button"
                  aria-label={`Remove ${pickLabel(pick, zone)}`}
                  onClick={() => choose(picks.filter((p) => p !== pick))}
                  className="inline-flex h-11 w-11 items-center justify-center rounded text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <X aria-hidden className="h-4 w-4" />
                </button>
              </li>
            ))}
          </ul>
        )}
        {(!isClass || missing > 0) && (
          <SingleTimePicker
            className="w-full"
            expertId={subject.expertProfileId}
            zone={zone}
            theme="light"
            audience="host"
            purpose="allocate"
            sessionMinutes={sessionMinutes}
            event={isClass ? { classId: eventId } : { webinarId: eventId }}
            allowedStart={subject.allowedStart}
            allowedEnd={subject.allowedEnd}
            fullDays={fullDays}
            staying={staying}
            ownHoursOnly
            value={isClass ? null : (picks[0] ?? null)}
            onChange={(value) => {
              if (isClass) {
                if (value) choose([...picks, value]);
              } else {
                choose(value ? [value] : []);
              }
            }}
          />
        )}
      </div>
      <div className="shrink-0 space-y-2 border-t border-border bg-background py-3">
        {refusal && (
          <p role="alert" className="text-sm text-red-700 dark:text-red-400">
            {refusal}
          </p>
        )}
        <Button
          className="min-h-11 w-full"
          disabled={busy || picks.length === 0 || (missing > 0 && !canSavePart)}
          onClick={() => void save()}
        >
          {busy ? "Saving…" : label}
        </Button>
      </div>
    </div>
  );
}
