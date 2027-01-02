"use client";

import { useMemo, useState } from "react";

import { Button } from "@/components/ui/button";
import { toast } from "@/components/ui/use-toast";
import { MobileAutoSchedule } from "@/components/scheduling/MobileAutoSchedule";
import {
  MobileDayListPicker,
  type MobileDayListPickerProps,
} from "@/components/scheduling/MobileDayListPicker";
import type { TimePickerSubject } from "@/components/scheduling/time-picker-policy";
import { useHandPickedSave } from "@/hooks/scheduling/useHandPickedSave";
import { classifyAllocationFailure } from "@/hooks/scheduling/useScheduling";
import {
  partiallyScheduled,
  timingsSaved,
} from "@/lib/scheduling/allocationMessages";
import type { DayListPick } from "@/lib/scheduling/day-list";
import { isReleasedForReschedule } from "@/utils/scheduling-engine/types";

const sessionsWord = (count: number) =>
  `${count} session${count === 1 ? "" : "s"}`;

/**
 * An expert sets the times of a 1:1 or a mentorship's open week on a screen too narrow
 * for the week grid: by hand from the day list learners have, or with auto-schedule.
 * What a save sends is what the grid sends for the same picks.
 */
export function MobilePickTimes({
  eventType,
  eventId,
  subject,
  zone,
  lead,
  dayCap,
  focusAt,
  onPicksChange,
  onDone,
  onConflict,
  onRequestRefresh,
}: Readonly<{
  eventType: "consultation" | "mentorship";
  eventId: string;
  subject: TimePickerSubject;
  zone: string;
  lead: MobileDayListPickerProps["lead"];
  dayCap: MobileDayListPickerProps["dayCap"];
  focusAt?: Date;
  /** Whether there are picks that are not saved yet. */
  onPicksChange: (unsaved: boolean) => void;
  onDone: () => void;
  /** Scheduled elsewhere, or no longer open to scheduling. */
  onConflict?: () => void;
  /** The request changed under this page: read it again. */
  onRequestRefresh?: () => void;
}>) {
  const { entitlement } = subject;
  const releasing = subject.hasReleasedSlots === true;
  const live = useMemo(
    () => (subject.slots ?? []).filter((slot) => !slot.deletedAt),
    [subject.slots],
  );
  // The booking's own holds and moving sessions: a new time may take theirs.
  const own = useMemo(() => live.filter((slot) => slot.isTentative), [live]);
  const topUp =
    eventType === "mentorship" &&
    !releasing &&
    live.some((slot) => !slot.isTentative);
  const needed = entitlement
    ? entitlement.rescheduling || entitlement.cycle.nextBatch
    : 1;
  const sessionMinutes = Math.round(
    (subject.sessionDurationInHours ?? subject.durationInHours ?? 1) * 60,
  );

  const [picks, setPicks] = useState<DayListPick[]>([]);
  const { busy, refusal, picksChanged, save } = useHandPickedSave({
    eventType,
    eventId,
    expertId: subject.expertProfileId,
    zone,
  });
  const show = (next: DayListPick[]) => {
    setPicks(next);
    onPicksChange(next.length > 0);
  };

  const missing = needed - picks.length;
  // Released sessions get new times all together; an open week may be filled in parts.
  const canSavePart = eventType === "mentorship" && !releasing;

  const saveLabel =
    missing > 0 && picks.length > 0
      ? `Save ${picks.length} of ${needed}`
      : "Save times";

  const submit = async () => {
    const { response, keep } = await save(picks, {
      initialAllocation: !releasing,
      expectedTentativeSlotCount: releasing ? own.length : undefined,
      topUp: topUp || undefined,
      allowPartial: missing > 0 || undefined,
    });
    if (response?.success) {
      show([]);
      toast(
        response.partial
          ? partiallyScheduled(
              response.placedSessions ?? 0,
              response.requiredSessions ?? 0,
              "manual",
              entitlement?.total,
            )
          : timingsSaved(response, { zone }),
      );
      onDone();
      return;
    }
    if (keep.length < picks.length) show(keep);
    if (!response) return;
    const action = classifyAllocationFailure({
      ...response,
      success: false,
      selectedSlots: [],
    });
    if (action === "request-refresh") onRequestRefresh?.();
    if (action === "allocated-elsewhere" || action === "request-changed") {
      toast({ title: "Nothing was saved", description: response.error });
      onConflict?.();
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Held still while a save runs: its answer is about these picks. */}
      <fieldset
        disabled={busy}
        className="min-h-0 min-w-0 flex-1 space-y-6 overflow-y-auto pb-4"
      >
        <div className="flex justify-center rounded-lg border border-border p-4 text-center">
          <MobileAutoSchedule
            eventType={eventType}
            eventId={eventId}
            expertId={subject.expertProfileId}
            zone={zone}
            entitlement={entitlement}
            releasing={releasing}
            initialAllocation={!releasing}
            topUp={topUp}
            onDone={onDone}
          />
        </div>
        {needed > 0 && (
          <section aria-labelledby="pick-by-hand" className="space-y-3">
            <h2 id="pick-by-hand" className="text-sm font-semibold">
              Or pick the times yourself
            </h2>
            <MobileDayListPicker
              expertId={subject.expertProfileId}
              learnerUserId={subject.counterpartUserId}
              mentorshipId={eventType === "mentorship" ? eventId : undefined}
              releasingIds={
                releasing
                  ? live.filter(isReleasedForReschedule).map((slot) => slot.id)
                  : undefined
              }
              dayCap={dayCap}
              zone={zone}
              sessionMinutes={sessionMinutes}
              timesNeeded={needed}
              allowedStart={subject.allowedStart}
              allowedEnd={subject.allowedEnd}
              lead={lead}
              movingSessions={own.map((slot) => ({
                startsAt: new Date(slot.startsAt).toISOString(),
                endsAt: new Date(
                  slot.endsAt ??
                    new Date(slot.startsAt).getTime() + sessionMinutes * 60_000,
                ).toISOString(),
              }))}
              showProposals
              focusAt={focusAt}
              value={picks}
              onChange={(next) => {
                picksChanged();
                show(next);
              }}
            />
          </section>
        )}
      </fieldset>
      {needed > 0 && (
        <div className="shrink-0 space-y-2 border-t border-border bg-background py-3">
          {refusal && (
            <p role="alert" className="text-sm text-red-700 dark:text-red-400">
              {refusal}
            </p>
          )}
          {canSavePart && picks.length > 0 && missing > 0 && (
            <p className="text-xs text-muted-foreground">
              The other {sessionsWord(missing)} can get{" "}
              {missing === 1 ? "a time" : "times"} later. Your learner is told
              now how many are booked.
            </p>
          )}
          <Button
            className="min-h-11 w-full"
            disabled={
              busy || picks.length === 0 || (missing > 0 && !canSavePart)
            }
            onClick={() => void submit()}
          >
            {busy ? "Saving…" : saveLabel}
          </Button>
        </div>
      )}
    </div>
  );
}
