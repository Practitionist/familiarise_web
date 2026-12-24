"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useState } from "react";
import { z } from "zod";

import {
  SingleTimePicker,
  type SingleTimeValue,
} from "@/components/scheduling/SingleTimePicker";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useLazyJoinMeeting } from "@/hooks/scheduling/useLazyJoinMeeting";
import { useToast } from "@/hooks/use-toast";
import { createSubmissionKeys } from "@/lib/api/submission-key";
import { getOccurrenceJoinState } from "@/lib/appointments/occurrences";
import { fetchWithIdentity } from "@/lib/auth/identity-header";
import {
  EXTRA_SESSION_WINDOW_DAYS,
  extraLengthChoices,
  latestExtraStart,
} from "@/lib/booking/extra-session-rules";
import { RESCHEDULE_LEAD_TIME_MS } from "@/lib/booking/lead-time";
import { invalidateAvailability } from "@/lib/scheduling/use-availability-window";
import { useViewerZone } from "@/lib/time/use-viewer-zone";
import { formatForViewer } from "@/lib/time/viewer-zone";

import { postSessionAction } from "./ClassSessionControls";
import {
  SessionConfirmDialog,
  type PendingConfirm,
} from "./SessionConfirmDialog";

const ExtrasSchema = z.object({
  allowed: z.number(),
  used: z.number(),
  longestMinutes: z.number(),
  lastSoldEndsAt: z.string(),
  extras: z.array(
    z.object({
      id: z.string(),
      occurrenceId: z.string(),
      ordinal: z.number(),
      startsAt: z.string(),
      endsAt: z.string(),
      cancelled: z.boolean(),
      hasRecording: z.boolean(),
    }),
  ),
});
type Extras = z.infer<typeof ExtrasSchema>;
type Extra = Extras["extras"][number];

const WORDS = {
  class: {
    booking: "class",
    allowance: "A class gets one for every four sessions it sold.",
    empty: "Add a free doubt session or revision for the whole class.",
    audience: "the whole class",
    windowFrom: "the class's last session",
    everyone: "Every learner in the class is",
    told: "Your learners have been told.",
  },
  mentorship: {
    booking: "plan",
    allowance: "A plan gets one for every four sessions it sold.",
    empty: "Add a free doubt session or revision for your learner.",
    audience: "your learner",
    windowFrom: "the plan ends",
    everyone: "Your learner is",
    told: "Your learner has been told.",
  },
} as const;
const AddedSchema = z.object({ attendeesWithClash: z.number() });

/**
 * The free extra sessions of a sold class or mentorship. The host adds one, and moves or cancels one still ahead; everybody in it
 * sees when they are and joins from here, because an extra has no page of its own.
 */
export function ExtraSessions({
  appointmentId,
  classId,
  expertProfileId,
  role,
  canManage,
  joinWindowMs,
  recordingsHref,
}: Readonly<{
  appointmentId: string;
  /** The class, or null on a mentorship. */
  classId: string | null;
  expertProfileId: string | null;
  role: "expert" | "learner";
  /** The viewer acts for the host, not a co-host. */
  canManage: boolean;
  joinWindowMs?: number;
  /** The recordings page of one booking, on this viewer's side. */
  recordingsHref: (appointmentId: string) => string;
}>) {
  const words = WORDS[classId ? "class" : "mentorship"];
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const viewer = useViewerZone();
  const joinMeeting = useLazyJoinMeeting();
  const [joiningId, setJoiningId] = useState<string | null>(null);
  /** The dialog is open: to add one, or to move this one. */
  const [placing, setPlacing] = useState<"new" | Extra | null>(null);
  const [pending, setPending] = useState<PendingConfirm | null>(null);
  const url = `/api/appointments/${appointmentId}/extra-sessions`;
  const queryKey = ["extra-sessions", appointmentId];
  const read = useQuery({
    queryKey,
    queryFn: async () => {
      const response = await fetchWithIdentity(url);
      if (!response.ok) throw new Error("Couldn't load the extra sessions.");
      return ExtrasSchema.parse(await response.json());
    },
  });
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey });
    void invalidateAvailability(queryClient, expertProfileId ?? undefined);
  };
  const cancel = useMutation({
    mutationFn: (extra: Extra) =>
      postSessionAction(`${url}/${extra.id}/cancel`),
    onSuccess: () => toast({ title: "Extra session cancelled" }),
    onError: (error: Error) =>
      toast({
        title: "Couldn't cancel the extra session",
        description: error.message,
        variant: "destructive",
      }),
    onSettled: refresh,
  });

  const manages = role === "expert" && canManage;
  const data = read.data;
  if (!data && !read.isError) return null;
  if (data?.extras.length === 0 && !manages) return null;

  const when = (startsAt: string) =>
    formatForViewer(new Date(startsAt), viewer, "EEE d MMM, h:mm a");
  const join = async (extra: Extra) => {
    setJoiningId(extra.id);
    const session = {
      id: extra.occurrenceId,
      startsAt: extra.startsAt,
      endsAt: extra.endsAt,
      isTentative: false,
      appointmentId: extra.id,
    };
    const leaving = await joinMeeting(
      {
        id: extra.id,
        appointmentType: "EXTRA_SESSION",
        occurrences: [session],
      },
      session,
    );
    if (!leaving) setJoiningId(null);
  };
  const usedUp = !!data && data.used >= data.allowed;

  return (
    <section
      aria-label="Extra sessions"
      className="rounded-2xl border border-border/80 bg-card p-5 sm:p-6"
    >
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-[15px] font-semibold tracking-tight text-foreground">
            Extra sessions
          </h2>
          {manages && data && (
            <p className="text-sm text-muted-foreground tabular-nums">
              {data.used} of {data.allowed} used
            </p>
          )}
        </div>
        {manages && data && (
          <Button
            variant="outline"
            size="sm"
            disabled={usedUp || !expertProfileId}
            onClick={() => setPlacing("new")}
          >
            Add an extra session
          </Button>
        )}
      </div>
      {read.isError && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 text-sm"
        >
          <p>Couldn&apos;t load the extra sessions.</p>
          <Button
            variant="outline"
            size="sm"
            disabled={read.isFetching}
            onClick={() => void read.refetch()}
          >
            Try again
          </Button>
        </div>
      )}
      {manages && usedUp && (
        <p className="mb-3 text-sm text-muted-foreground">
          You&apos;ve used all {data.allowed}. {words.allowance}
        </p>
      )}
      {data?.extras.length === 0 && (
        <p className="text-sm text-muted-foreground">{words.empty}</p>
      )}
      <ul className="divide-y divide-border">
        {data?.extras.map((extra) => {
          const state = extra.cancelled
            ? "cancelled"
            : getOccurrenceJoinState(
                { ...extra, isTentative: false },
                { joinWindowMs },
              );
          const untilStart = new Date(extra.startsAt).getTime() - Date.now();
          const ahead = !extra.cancelled && untilStart > 0;
          const movable = ahead && untilStart >= RESCHEDULE_LEAD_TIME_MS;
          return (
            <li
              key={extra.id}
              className="flex flex-wrap items-center justify-between gap-2 py-3 first:pt-0 last:pb-0"
            >
              <div>
                <p className="text-sm font-medium">Extra {extra.ordinal}</p>
                <p className="text-sm text-muted-foreground tabular-nums">
                  {when(extra.startsAt)}
                </p>
              </div>
              <div className="flex items-center gap-2">
                {state === "cancelled" && (
                  <span className="text-sm text-muted-foreground">
                    Cancelled
                  </span>
                )}
                {state === "ended" && (
                  <span className="text-sm text-muted-foreground">Ended</span>
                )}
                {extra.hasRecording && (
                  <Button variant="outline" size="sm" asChild>
                    <Link
                      href={recordingsHref(extra.id)}
                      aria-label={`Watch the recording of Extra ${extra.ordinal}`}
                    >
                      Recording
                    </Link>
                  </Button>
                )}
                {state === "joinable" && (
                  <Button
                    size="sm"
                    disabled={joiningId === extra.id}
                    onClick={() => void join(extra)}
                  >
                    Join
                  </Button>
                )}
                {manages && movable && expertProfileId && (
                  <Button
                    variant="outline"
                    size="sm"
                    aria-label={`Move Extra ${extra.ordinal}`}
                    onClick={() => setPlacing(extra)}
                  >
                    Move
                  </Button>
                )}
                {manages && ahead && (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={cancel.isPending}
                    aria-label={`Cancel Extra ${extra.ordinal}`}
                    onClick={() =>
                      setPending({
                        title: `Cancel Extra ${extra.ordinal}?`,
                        body: `${words.everyone} told that the session on ${when(extra.startsAt)} is off. The ${words.booking} itself goes ahead, and you can add another extra session instead.`,
                        confirmLabel: "Cancel this extra session",
                        onConfirm: () => cancel.mutate(extra),
                      })
                    }
                  >
                    Cancel
                  </Button>
                )}
              </div>
            </li>
          );
        })}
      </ul>
      <SessionConfirmDialog
        pending={pending}
        onClose={() => setPending(null)}
      />
      {placing && data && expertProfileId && (
        <PlaceExtraDialog
          url={url}
          moving={placing === "new" ? null : placing}
          classId={classId}
          expertProfileId={expertProfileId}
          longestMinutes={data.longestMinutes}
          latestStart={latestExtraStart(new Date(data.lastSoldEndsAt))}
          onChanged={refresh}
          onClose={() => setPlacing(null)}
        />
      )}
    </section>
  );
}

/**
 * One time, with what adding or moving it means; a new one also gets a length. It stays open when the server refuses,
 * so another time can be picked.
 */
function PlaceExtraDialog({
  url,
  moving,
  classId,
  expertProfileId,
  longestMinutes,
  latestStart,
  onChanged,
  onClose,
}: Readonly<{
  url: string;
  /** The extra that moves, at its own length; null when one is added. */
  moving: Extra | null;
  classId: string | null;
  expertProfileId: string;
  longestMinutes: number;
  latestStart: Date;
  onChanged: () => void;
  onClose: () => void;
}>) {
  const words = WORDS[classId ? "class" : "mentorship"];
  const { toast } = useToast();
  const viewer = useViewerZone();
  const [keyFor] = useState(createSubmissionKeys);
  const lengths = moving ? [] : extraLengthChoices(longestMinutes);
  const [minutes, setMinutes] = useState(
    moving
      ? (Date.parse(moving.endsAt) - Date.parse(moving.startsAt)) / 60_000
      : (lengths.at(-1) ?? 0),
  );
  const name = moving ? `Extra ${moving.ordinal}` : "an extra session";
  const when = (startsAt: string) =>
    formatForViewer(new Date(startsAt), viewer, "EEE d MMM, h:mm a");
  const [picked, setPicked] = useState<SingleTimeValue | null>(null);
  const place = useMutation({
    mutationFn: async (startsAt: string) => {
      const body = moving ? { startsAt } : { startsAt, minutes };
      const key = keyFor(body);
      return AddedSchema.parse(
        await postSessionAction(
          moving ? `${url}/${moving.id}/move` : url,
          body,
          { "Idempotency-Key": key },
        ),
      );
    },
    onSuccess: ({ attendeesWithClash: busy }) => {
      toast({
        title: moving ? "Extra session moved" : "Extra session added",
        description:
          busy === 0
            ? words.told
            : `${words.told} ${busy === 1 ? "1 learner has" : `${busy} learners have`} another booking at that time.`,
      });
      onClose();
    },
    onError: (error: Error) => {
      toast({
        title: `Couldn't ${moving ? "move" : "add"} the extra session`,
        description: error.message,
        variant: "destructive",
      });
      setPicked(null);
    },
    onSettled: onChanged,
  });
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{moving ? `Move ${name}` : `Add ${name}`}</DialogTitle>
          <DialogDescription>
            {moving
              ? `It is on ${when(moving.startsAt)} and keeps its length and its place.`
              : `A free session for ${words.audience}.`}{" "}
            Pick a time at least 24 hours away, and at most{" "}
            {EXTRA_SESSION_WINDOW_DAYS} days after {words.windowFrom}.
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="space-y-4">
          {!moving && (
            <fieldset className="flex flex-wrap items-center gap-3 text-sm">
              <legend className="mb-1 font-medium">Length</legend>
              {lengths.map((length) => (
                <label key={length} className="flex items-center gap-1.5">
                  <input
                    type="radio"
                    name="extra-length"
                    checked={minutes === length}
                    onChange={() => {
                      setMinutes(length);
                      setPicked(null);
                    }}
                  />
                  {length} min
                </label>
              ))}
            </fieldset>
          )}
          <SingleTimePicker
            className="w-full"
            expertId={expertProfileId}
            zone={viewer.zone}
            theme="light"
            audience="host"
            sessionMinutes={minutes}
            purpose="retime"
            event={classId ? { classId } : undefined}
            latestStart={latestStart}
            ownHoursOnly
            value={picked}
            onChange={setPicked}
          />
          {picked && (
            <div
              role="status"
              className="space-y-1 rounded-xl border border-border bg-muted/40 p-3 text-sm"
            >
              <p className="font-medium tabular-nums">
                {moving && `${when(moving.startsAt)} → `}
                {when(picked.startsAt)}
              </p>
              <p className="text-muted-foreground">
                {moving
                  ? `The ${words.booking}'s own sessions keep their times. ${words.everyone} told the old and the new time now.`
                  : `It's free: you aren't paid for it, and no price, refund or session of the ${words.booking} changes. ${words.everyone} told now.`}
              </p>
            </div>
          )}
        </DialogBody>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Not now
          </Button>
          <Button
            disabled={!picked || place.isPending}
            onClick={() => picked && place.mutate(picked.startsAt)}
          >
            {moving ? "Move it" : "Add it"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
