"use client";

import { createContext, useContext, useMemo, type ReactNode } from "react";
import Link from "next/link";
import { useWatch, type Control, type FieldValues } from "react-hook-form";

import {
  SingleTimePicker,
  type SingleTimeValue,
} from "@/components/scheduling/SingleTimePicker";
import {
  FormControl,
  FormDescription,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
  RequiredMark,
} from "@/components/ui/form";
import type { AvailabilityEvent } from "@/lib/scheduling/use-availability-window";
import { useViewerZone } from "@/lib/time/use-viewer-zone";
import { formatInViewerZone } from "@/lib/time/viewer-zone";
import type { FieldSpec } from "./manifest";

/**
 * The host whose calendar labels an offering's session times, and the saved
 * webinar or class being edited, whose own sessions read free; absent outside the editor.
 * `ownHoursOnly` when someone else places the host's time, which only the host may put outside their hours.
 */
const SessionHostContext = createContext<{
  expertProfileId: string;
  event?: AvailabilityEvent;
  movesAt?: string;
  ownHoursOnly?: boolean;
} | null>(null);

export function SessionHostProvider({
  expertProfileId: consultantProfileId,
  event,
  movesAt,
  ownHoursOnly,
  children,
}: Readonly<{
  expertProfileId: string;
  event?: AvailabilityEvent;
  /** Where a sold event is moved; its time is then read-only here. */
  movesAt?: string;
  ownHoursOnly?: boolean;
  children: ReactNode;
}>) {
  const value = useMemo(
    () => ({
      expertProfileId: consultantProfileId,
      event,
      movesAt,
      ownHoursOnly,
    }),
    [consultantProfileId, event, movesAt, ownHoursOnly],
  );
  return (
    <SessionHostContext.Provider value={value}>
      {children}
    </SessionHostContext.Provider>
  );
}

function toValue(value: unknown, minutes: number): SingleTimeValue | null {
  if (!value) return null;
  const date = new Date(value as string | number | Date);
  if (Number.isNaN(date.getTime())) return null;
  return {
    startsAt: date.toISOString(),
    endsAt: new Date(date.getTime() + minutes * 60_000).toISOString(),
  };
}

/** The time people booked, and the button that moves it. */
function SoldTime({
  at,
  zone,
  movesAt,
}: Readonly<{ at: unknown; zone: string; movesAt: string }>) {
  const value = toValue(at, 0);
  return (
    <div className="space-y-1 text-sm">
      {value && (
        <p className="font-medium text-foreground">
          {formatInViewerZone(
            new Date(value.startsAt),
            zone,
            "EEE d MMM yyyy, h:mm a",
          )}
        </p>
      )}
      <p className="text-muted-foreground">
        People have booked this time, so it changes with Move on the booking
        page, which tells them.{" "}
        <Link
          href={movesAt}
          className="font-medium underline underline-offset-4"
        >
          Open the booking
        </Link>
      </p>
    </div>
  );
}

/**
 * A webinar's start, picked on the host's own
 * calendar with the event-time rules the server enforces. The form keeps an
 * ISO string.
 */
export function SessionTimeField<T extends FieldValues = FieldValues>({
  control,
  spec,
}: Readonly<{ control: Control<T>; spec: FieldSpec }>) {
  const host = useContext(SessionHostContext);
  const { zone } = useViewerZone();
  const hours = useWatch({
    control,
    compute: (values: T) =>
      Number((values as Record<string, unknown>)[spec.durationName ?? ""]) || 1,
  });
  return (
    <FormField
      control={control}
      name={spec.name as never}
      render={({ field }) => (
        <FormItem>
          <FormLabel>
            {spec.label}
            {spec.required && <RequiredMark />}
          </FormLabel>
          {host?.movesAt ? (
            <SoldTime at={field.value} zone={zone} movesAt={host.movesAt} />
          ) : (
            <FormControl>
              {host ? (
                <SingleTimePicker
                  consultantId={host.expertProfileId}
                  zone={zone}
                  theme="light"
                  audience="host"
                  ownHoursOnly={host.ownHoursOnly}
                  sessionMinutes={Math.round(hours * 60)}
                  purpose="create"
                  event={host.event}
                  value={toValue(field.value, Math.round(hours * 60))}
                  onChange={(picked) =>
                    field.onChange(picked?.startsAt ?? null)
                  }
                />
              ) : (
                <p className="text-sm text-muted-foreground">
                  Save the offering first, then pick its time.
                </p>
              )}
            </FormControl>
          )}
          {spec.description && (
            <FormDescription>{spec.description}</FormDescription>
          )}
          <FormMessage />
        </FormItem>
      )}
    />
  );
}
