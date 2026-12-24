"use client";

import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { CalendarClock, Loader2 } from "lucide-react";
import { z } from "zod";

import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import {
  SingleTimePicker,
  type SingleTimeValue,
} from "@/components/scheduling/SingleTimePicker";
import { fetchWithIdentity } from "@/lib/auth/identity-header";
import { useViewerZone } from "@/lib/time/use-viewer-zone";
import { formatForViewer } from "@/lib/time/viewer-zone";

const MovesSchema = z.object({ movesLeft: z.number().int().nonnegative() });

interface RetimeDialogProps {
  isOpen: boolean;
  /** Resolves once the move landed or was refused; the dialog closes on true. */
  onConfirm: (startsAt: string) => Promise<boolean>;
  onCancel: () => void;
  title: string;
  /** The host whose calendar labels the new times. */
  expertId: string;
  /** The session keeps its length; the picker checks that much free time. */
  sessionMinutes: number;
  /** The webinar being moved: its own session reads free, its co-hosts' time busy. */
  webinarId?: string;
  appointmentId?: string;
  /** Set when someone other than the host moves it. */
  ownHoursOnly?: boolean;
  /** Set when the host missed this webinar: the picker then sets its one new date, which is not a move. */
  newDate?: { offerBy: Date; latestStart: Date } | null;
  isLoading?: boolean;
}

/**
 * Re-time moves a published webinar to a new date in one step: attendees are
 * told, keep their seats, and may leave with a full refund for a while. It is
 * not Cancel, which ends the webinar and refunds everyone now. The new start is
 * picked on the host's own calendar, at least 24 hours out and on the half hour.
 */
export function RetimeDialog({
  isOpen,
  onConfirm,
  onCancel,
  title,
  expertId,
  sessionMinutes,
  webinarId,
  appointmentId,
  ownHoursOnly,
  newDate = null,
  isLoading = false,
}: Readonly<RetimeDialogProps>) {
  const viewer = useViewerZone();
  const { zone } = viewer;
  const [picked, setPicked] = useState<SingleTimeValue | null>(null);

  // When it can't be read the picker still shows, and the server decides.
  const moves = useQuery({
    queryKey: ["webinar-moves-left", appointmentId],
    enabled: isOpen && !!appointmentId && !newDate,
    staleTime: 0,
    queryFn: async () => {
      const response = await fetchWithIdentity(
        `/api/appointments/${appointmentId}/retime`,
      );
      if (!response.ok) throw new Error("Couldn't read the moves left.");
      return MovesSchema.parse(await response.json());
    },
  });
  const movesLeft = newDate ? undefined : moves.data?.movesLeft;
  const usedUp = movesLeft === 0;

  const close = () => {
    setPicked(null);
    onCancel();
  };

  return (
    <AlertDialog open={isOpen} onOpenChange={(open) => !open && close()}>
      <AlertDialogContent className="max-h-[calc(100dvh-1.5rem)] max-w-3xl grid-cols-[minmax(0,1fr)] overflow-y-auto">
        <AlertDialogHeader>
          <AlertDialogTitle className="flex items-center gap-2">
            <CalendarClock className="h-5 w-5 text-amber-500" />
            {newDate ? "Set a new date for this webinar" : "Move this webinar"}
          </AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div className="space-y-2">
              <p>
                Pick the new start for <strong>&quot;{title}&quot;</strong>. It
                keeps its length.
              </p>
              <p className="text-muted-foreground">
                {newDate
                  ? `Set it by ${formatForViewer(newDate.offerBy, viewer, "EEE d MMM, h:mm a")}, or every seat is refunded. Everyone keeps their seat and may leave with a full refund until the new webinar starts. You can set a new date once.`
                  : "Everyone enrolled is told and keeps their seat. Anyone who can't make the new time can leave with a full refund."}
              </p>
              <p className="text-muted-foreground text-sm">
                To end the webinar and refund everyone now, use{" "}
                <strong>Cancel booking</strong>.
              </p>
            </div>
          </AlertDialogDescription>
        </AlertDialogHeader>
        {usedUp && (
          <p className="text-sm">
            It was already moved twice, the most a sold webinar can move. Use{" "}
            <strong>Cancel booking</strong> instead, and everyone is refunded in
            full.
          </p>
        )}
        {movesLeft === 1 && (
          <p className="text-sm text-muted-foreground">
            A sold webinar moves at most twice. This is the last time you can
            move it.
          </p>
        )}
        {!usedUp && (
          <SingleTimePicker
            expertId={expertId}
            zone={zone}
            theme="light"
            audience="host"
            sessionMinutes={sessionMinutes}
            purpose="retime"
            ownHoursOnly={ownHoursOnly}
            event={webinarId ? { webinarId, moving: !newDate } : undefined}
            latestStart={newDate?.latestStart}
            value={picked}
            onChange={setPicked}
          />
        )}
        <AlertDialogFooter>
          <AlertDialogCancel onClick={close} disabled={isLoading}>
            {newDate ? "Not now" : "Keep the date"}
          </AlertDialogCancel>
          {!usedUp && (
            <Button
              onClick={() => {
                if (!picked) return;
                void onConfirm(picked.startsAt).then((moved) => {
                  if (moved) setPicked(null);
                });
              }}
              disabled={isLoading || !picked}
            >
              {isLoading ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin mr-2" />
                  {newDate ? "Saving..." : "Moving..."}
                </>
              ) : (
                <>{newDate ? "Set the new date" : "Move webinar"}</>
              )}
            </Button>
          )}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
