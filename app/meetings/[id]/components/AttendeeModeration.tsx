"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import {
  type Call,
  hasAudio,
  type StreamVideoParticipant,
  useCall,
  useCallStateHooks,
} from "@stream-io/video-react-sdk";
import { Mic, MicOff } from "lucide-react";
import { z } from "zod";

import {
  RemoveParticipantDialog,
  type RemovalChoice,
} from "@/components/events/RemoveParticipantDialog";
import { useToast } from "@/hooks/use-toast";
import {
  STAGE_QA_EVENT_TYPES,
  stageHoldersSchema,
} from "@/lib/meetings/stage-qa";
import {
  CO_PRESENTER_CALL_ROLE,
  HOST_CALL_ROLE,
  VIEWER_CALL_ROLE,
} from "@/lib/stream/call-cid";
import { cn } from "@/utils/tailwind";

import { FOCUS, Spinner } from "./ui";

const removalResult = z.object({
  removed: z.boolean(),
  caseReference: z.string().optional(),
  earningsHeld: z.boolean().optional(),
});
const refusalBody = z.object({ error: z.string().min(1) });

const useNoParticipants = () => [];
const useNoUser = () => undefined;

const stageUrl = (callId: string) =>
  `/api/meetings/${encodeURIComponent(callId)}/stage`;

/** The people a host brought on stage, read again whenever the server says it changed or this host's lock is answered. */
function useStageHolders(call: Call | undefined, lockAnswers: number) {
  const [holders, setHolders] = useState<ReadonlySet<string>>(new Set());
  const latestRead = useRef(0);
  const callId = call?.id;

  const refresh = useCallback(async () => {
    if (!callId) return;
    const read = ++latestRead.current;
    try {
      const response = await fetch(stageUrl(callId));
      if (!response.ok) return;
      const { userIds } = stageHoldersSchema.parse(await response.json());
      if (read === latestRead.current) setHolders(new Set(userIds));
    } catch {
      // The last list stands; anyone publishing is offered the control anyway.
    }
  }, [callId]);

  useEffect(() => {
    void refresh();
  }, [refresh, lockAnswers]);

  useEffect(
    () =>
      call?.on("custom", (event) => {
        const type = event.custom?.type;
        // A lowered hand changes nobody's place, so the list stands.
        const isStageChange =
          type === STAGE_QA_EVENT_TYPES.STAGE_CHANGED &&
          event.custom.action !== "lower";
        if (isStageChange || type === STAGE_QA_EVENT_TYPES.ROOM_LOCK_CHANGED) {
          void refresh();
        }
      }),
    [call, refresh],
  );

  return { holders, refresh };
}

interface TakeOffStageButtonProps {
  callId: string;
  userId: string;
  name: string;
  onDone: () => Promise<void>;
}

/** Ends one attendee's stage grant; they stay in the room as a viewer and may ask to speak again. */
function TakeOffStageButton({
  callId,
  userId,
  name,
  onDone,
}: Readonly<TakeOffStageButtonProps>) {
  const { toast } = useToast();
  const [isPending, setIsPending] = useState(false);

  const takeOff = async (row: HTMLElement | null) => {
    setIsPending(true);
    try {
      const response = await fetch(stageUrl(callId), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ targetUserId: userId, action: "revoke" }),
      });
      if (!response.ok) {
        const body = refusalBody.safeParse(
          await response.json().catch(() => null),
        );
        throw new Error(body.success ? body.data.error : "Please try again.");
      }
      toast({
        title: `${name} is off the stage`,
        description: "They can still watch, and can ask to speak again.",
      });
      await onDone();
      // This button leaves with the grant, so focus goes to its attendee's row.
      const active = document.activeElement;
      if (active === document.body || row?.contains(active)) row?.focus();
    } catch (error) {
      toast({
        title: `Could not take ${name} off the stage`,
        description:
          error instanceof Error ? error.message : "Please try again.",
        variant: "destructive",
      });
    } finally {
      setIsPending(false);
    }
  };

  return (
    <button
      type="button"
      aria-label={`Take off stage: ${name}`}
      aria-busy={isPending}
      disabled={isPending}
      data-testid={`take-off-stage-${userId}`}
      onClick={(event) => void takeOff(event.currentTarget.closest("li"))}
      className={cn(
        "inline-flex min-h-10 w-full items-center gap-2 rounded-lg font-semibold underline underline-offset-4 disabled:opacity-60",
        FOCUS,
      )}
    >
      {isPending && <Spinner className="h-4 w-4" />}
      Take off stage
    </button>
  );
}

interface AttendeeModerationProps {
  eventTitle: string;
  /** False in an extra session's room, which holds no seat a conduct removal could end. */
  canRemove: boolean;
  /** True for a host or co-host of a webinar or class; everyone else only reads the list. */
  canModerate?: boolean;
  /** Moves with each answer to this host's own press of a class room's lock. */
  lockAnswers?: number;
}

/** A list this long gets a search box. */
const SEARCH_ABOVE = 12;

const roleNote = (participant: StreamVideoParticipant) => {
  if (participant.roles?.includes(HOST_CALL_ROLE)) return ", expert";
  if (participant.roles?.includes(CO_PRESENTER_CALL_ROLE)) {
    return ", co-presenter";
  }
  return "";
};

/**
 * Who is in the room. A host or co-host of a webinar or class may also take an
 * attendee off the stage, or remove them for conduct: the server ends the seat,
 * opens the support review and blocks them from the call, so the removal is
 * recorded and reviewed.
 */
export function AttendeeModeration({
  eventTitle,
  canRemove,
  canModerate = true,
  lockAnswers = 0,
}: Readonly<AttendeeModerationProps>) {
  const call = useCall();
  const { toast } = useToast();
  const hooks = useCallStateHooks();
  const useParticipants = hooks.useParticipants ?? useNoParticipants;
  const useLocalParticipant = hooks.useLocalParticipant ?? useNoUser;
  const participants: StreamVideoParticipant[] = useParticipants();
  const local = useLocalParticipant();
  const [target, setTarget] = useState<{ id: string; name: string } | null>(
    null,
  );
  const [search, setSearch] = useState("");
  const searchId = useId();

  const { holders, refresh } = useStageHolders(
    canModerate ? call : undefined,
    lockAnswers,
  );

  const remove = async (choice: RemovalChoice) => {
    if (!call || !target || choice.mode !== "CONDUCT") return;
    const response = await fetch(
      `/api/meetings/${encodeURIComponent(call.id)}/remove`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          targetUserId: target.id,
          reason: choice.reason,
          note: choice.note,
        }),
      },
    );
    if (!response.ok) {
      const body = refusalBody.safeParse(
        await response.json().catch(() => null),
      );
      throw new Error(
        body.success ? body.data.error : "We couldn't remove them. Try again.",
      );
    }
    const result = removalResult.parse(await response.json());
    if (!result.removed) {
      throw new Error(
        "They aren't an attendee of this session, so nothing changed.",
      );
    }
    toast({
      title: `${target.name} was removed`,
      description: `Support case ${result.caseReference ?? ""} reviews it and decides within 72 hours${
        result.earningsHeld
          ? "; your earnings from their seat are held until it decides"
          : ""
      }.`,
    });
  };

  const query = search.trim().toLowerCase();
  const shown = query
    ? participants.filter((p) =>
        (p.name || p.userId).toLowerCase().includes(query),
      )
    : participants;

  return (
    <section aria-label="In the room">
      <h3 className="font-bold">{participants.length} in the room</h3>
      {participants.length > SEARCH_ABOVE && (
        <div className="mt-2">
          <label htmlFor={searchId} className="sr-only">
            Search people
          </label>
          <input
            id={searchId}
            type="search"
            value={search}
            placeholder="Search people"
            onChange={(event) => setSearch(event.target.value)}
            className={cn(
              "h-12 w-full rounded-xl border-[1.5px] border-zinc-500 bg-black px-3.5 text-base placeholder:text-zinc-300",
              FOCUS,
            )}
          />
        </div>
      )}
      <ul className="mt-1">
        {shown.map((p) => {
          const name = p.name || "Attendee";
          const isMe = p.userId === local?.userId;
          const isAttendee =
            !isMe &&
            !p.roles?.includes(HOST_CALL_ROLE) &&
            !p.roles?.includes(CO_PRESENTER_CALL_ROLE);
          // The server decides who is a removable attendee; this only hides the
          // people the room already knows run it.
          const mayAct = Boolean(call) && canModerate && isAttendee;
          return (
            <li
              key={p.sessionId ?? p.userId}
              tabIndex={-1}
              className={cn(
                "flex min-h-12 flex-wrap items-center gap-x-3 border-b border-white/15 py-1.5",
                FOCUS,
              )}
            >
              <span className="min-w-0 flex-1 font-semibold [overflow-wrap:anywhere]">
                <span>{name}</span>
                <span className="font-normal text-zinc-300">
                  {isMe ? " (you)" : ""}
                  {roleNote(p)}
                </span>
              </span>
              {hasAudio(p) ? (
                <Mic
                  role="img"
                  aria-label="Microphone on"
                  className="h-4 w-4 shrink-0"
                />
              ) : (
                <MicOff
                  role="img"
                  aria-label="Microphone off"
                  className="h-4 w-4 shrink-0 text-zinc-400"
                />
              )}
              {mayAct && canRemove && (
                <button
                  type="button"
                  aria-label={`Remove ${name}`}
                  data-testid={`remove-attendee-${p.userId}`}
                  onClick={() => setTarget({ id: p.userId, name })}
                  className={cn(
                    "min-h-10 shrink-0 rounded-lg px-1 font-semibold underline underline-offset-4",
                    FOCUS,
                  )}
                >
                  Remove
                </button>
              )}
              {mayAct &&
                call &&
                (holders.has(p.userId) ||
                  (p.roles?.includes(VIEWER_CALL_ROLE) &&
                    (p.publishedTracks?.length ?? 0) > 0)) && (
                  <TakeOffStageButton
                    callId={call.id}
                    userId={p.userId}
                    name={name}
                    onDone={refresh}
                  />
                )}
            </li>
          );
        })}
      </ul>
      {canModerate && participants.length > 0 && (
        <RemoveParticipantDialog
          open={target !== null}
          onOpenChange={(open) => {
            if (!open) setTarget(null);
          }}
          attendeeName={target?.name ?? null}
          eventTitle={eventTitle}
          allowNoFault={false}
          onSubmit={remove}
        />
      )}
    </section>
  );
}
