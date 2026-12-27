"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  type Call,
  useCall,
  useCallStateHooks,
} from "@stream-io/video-react-sdk";
import { Loader2, MicOff, UserMinus } from "lucide-react";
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

/** The people a host brought on stage, read again whenever the server says it changed. */
function useStageHolders(call: Call | undefined) {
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
  }, [refresh]);

  useEffect(
    () =>
      call?.on("custom", (event) => {
        if (event.custom?.type === STAGE_QA_EVENT_TYPES.STAGE_CHANGED) {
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
      className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg px-2 py-1.5 text-xs text-zinc-300 transition-colors hover:bg-zinc-700 hover:text-white disabled:opacity-50"
    >
      {isPending ? (
        <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
      ) : (
        <MicOff className="h-3.5 w-3.5" aria-hidden="true" />
      )}
      Take off stage
    </button>
  );
}

interface AttendeeModerationProps {
  eventTitle: string;
  /** False in an extra session's room, which holds no seat a conduct removal could end. */
  canRemove: boolean;
}

/**
 * Host and co-host controls in the People tab of a webinar or class room: take an
 * attendee off the stage, or remove them for conduct. The server ends the seat, opens the support review
 * and blocks the attendee from the call, so the removal is recorded and reviewed.
 * The room mounts it only for a person the join route admitted as host.
 */
export function AttendeeModeration({
  eventTitle,
  canRemove,
}: Readonly<AttendeeModerationProps>) {
  const call = useCall();
  const { toast } = useToast();
  const hooks = useCallStateHooks();
  const useParticipants = hooks.useParticipants ?? useNoParticipants;
  const useLocalParticipant = hooks.useLocalParticipant ?? useNoUser;
  const participants = useParticipants();
  const local = useLocalParticipant();
  const [target, setTarget] = useState<{ id: string; name: string } | null>(
    null,
  );

  const { holders, refresh } = useStageHolders(call);

  // The server decides who is a removable attendee; this only hides the people
  // the room already knows are on the stage.
  const attendees = participants.filter(
    (p) =>
      p.userId !== local?.userId &&
      !p.roles?.includes(HOST_CALL_ROLE) &&
      !p.roles?.includes(CO_PRESENTER_CALL_ROLE),
  );
  if (!call || attendees.length === 0) return null;

  const remove = async (choice: RemovalChoice) => {
    if (!target || choice.mode !== "CONDUCT") return;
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

  return (
    <section
      aria-label="Manage attendees"
      className="border-b border-zinc-800 p-3"
    >
      <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-zinc-400">
        Attendees
      </h3>
      <ul className="max-h-48 space-y-1 overflow-y-auto">
        {attendees.map((p) => {
          const name = p.name || "Attendee";
          return (
            <li
              key={p.userId}
              tabIndex={-1}
              className="flex items-center justify-between gap-2 rounded-lg px-2 py-1.5 hover:bg-zinc-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            >
              <span className="min-w-0 flex-1 truncate text-sm text-zinc-200">
                {name}
              </span>
              {(holders.has(p.userId) ||
                (p.roles?.includes(VIEWER_CALL_ROLE) &&
                  (p.publishedTracks?.length ?? 0) > 0)) && (
                <TakeOffStageButton
                  callId={call.id}
                  userId={p.userId}
                  name={name}
                  onDone={refresh}
                />
              )}
              {canRemove && (
                <button
                  type="button"
                  aria-label={`Remove ${name}`}
                  title={`Remove ${name}`}
                  data-testid={`remove-attendee-${p.userId}`}
                  onClick={() => setTarget({ id: p.userId, name })}
                  className="shrink-0 rounded-lg p-1.5 text-zinc-400 transition-colors hover:bg-zinc-700 hover:text-red-400"
                >
                  <UserMinus className="h-4 w-4" />
                </button>
              )}
            </li>
          );
        })}
      </ul>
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
    </section>
  );
}
