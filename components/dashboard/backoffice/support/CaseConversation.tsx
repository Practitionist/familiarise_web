"use client";

import { useEffect, useRef, useState, useCallback } from "react";
import { Eye } from "lucide-react";
import { CaseAttachments } from "@/components/support/CaseAttachments";
import { useCaseTimeline } from "@/components/support/useCaseTimeline";
import { useThreadScroll } from "@/components/support/useThreadScroll";
import { Segmented } from "@/components/dashboard/Segmented";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { usePaymentView } from "@/hooks/usePaymentView";
import { paymentViewHeaders } from "@/lib/backoffice/payment-view-request";
import type { SavedReply } from "@/lib/support/saved-replies";
import { useZoneClock } from "@/lib/time/use-zone-clock";
import type {
  ArticleLink,
  CaseWorkspace,
  TimelineItem,
} from "@/types/support-case";
import { cn } from "@/utils/tailwind";
import { CaseInsertMenu } from "./CaseInsertMenu";
import { useQuery } from "@tanstack/react-query";
import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { throwSupportError } from "@/lib/support/error-copy";
import { parseCaseKey } from "@/lib/support/case-key";
import { supportKeys } from "@/lib/support/support-keys";
import {
  clearSentDraft,
  readDraft,
  readNote,
  writeDraft,
  writeNote,
} from "./replyDraftStore";
import type { useCaseMutations } from "./useCaseMutations";

export type ComposerMode = "reply" | "note";

const CLOSED_HINT_ID = "support-closed-hint";

const SPOKEN: Record<TimelineItem["author"], string> = {
  USER: "Customer said",
  AGENT: "Support said",
  BOT: "Assistant said",
  SYSTEM: "System",
};

const DEFAULT_NAME: Record<TimelineItem["author"], string> = {
  USER: "Customer",
  AGENT: "Support",
  BOT: "Assistant",
  SYSTEM: "Familiarise",
};

/** One message as a ruled line: who, when and what. A private note is tinted and says so. */
function Message({ item }: Readonly<{ item: TimelineItem }>) {
  const clock = useZoneClock();
  const presenter = item.actorKind === "PRESENTER";
  const name = item.authorName ?? DEFAULT_NAME[item.author];
  const automatic = item.author === "BOT" || item.author === "SYSTEM";
  let spoken = SPOKEN[item.author];
  if (presenter) spoken = "Presenter said";
  if (item.internal) spoken = "Private note";
  return (
    <li className={cn("px-4 py-3 sm:px-5", item.internal && "bg-amber-50")}>
      <p className="flex flex-wrap items-baseline justify-between gap-x-3 text-[13px]">
        <span className="font-medium">
          {name}
          {presenter && " · Presenter"}
          {item.internal && (
            <span className="font-normal text-amber-900"> · private note</span>
          )}
        </span>
        <time
          dateTime={item.at}
          title={clock.exactTitle(item.at) ?? undefined}
          className={item.internal ? "text-amber-900" : "text-muted-foreground"}
        >
          {clock.dateTime(item.at)}
        </time>
      </p>
      <p
        className={cn(
          "mt-1 max-w-prose whitespace-pre-wrap break-words text-sm",
          automatic && "text-muted-foreground",
        )}
      >
        <span className="sr-only">{spoken}: </span>
        {item.body}
      </p>
    </li>
  );
}

/**
 * The case timeline and its composer. Reply and Private note keep separate
 * drafts, so switching modes never sends a note's text to the customer.
 */
export function CaseConversation({
  data,
  mode,
  onModeChange,
  replyDraft,
  onReplyDraftChange,
  onReplySent,
  sending,
  onSend,
  replies,
  suggested,
  helpArticles,
  onInsert,
  onSelectReply,
  fill = false,
}: Readonly<{
  data: CaseWorkspace;
  mode: ComposerMode;
  onModeChange: (mode: ComposerMode) => void;
  replyDraft: string;
  onReplyDraftChange: (value: string) => void;
  /** A reply went out: drop its draft, unless a newer one has replaced it. */
  onReplySent: (message: string) => void;
  sending: boolean;
  onSend: (message: string, note: boolean) => Promise<unknown>;
  replies: SavedReply[];
  suggested: ArticleLink[];
  helpArticles: ArticleLink[];
  onInsert: (text: string) => void;
  onSelectReply?: (reply: SavedReply) => void;
  /** Takes its parent's height, with the messages scrolling inside it. */
  fill?: boolean;
}>) {
  const history = useCaseTimeline(
    data.caseId,
    data.timeline,
    data.nextBeforeSeq,
    data.hasMore,
  );
  const { viewerId } = useBackofficeCapability();
  const [note, setNote] = useState("");
  const [noteSaved, setNoteSaved] = useState(false);

  useEffect(() => {
    setNote(readNote(viewerId, data.key));
    setNoteSaved(false);
  }, [viewerId, data.key]);

  const changeNote = (value: string) => {
    setNote(value);
    writeNote(viewerId, data.key, value);
    setNoteSaved(true);
  };

  const scroll = useThreadScroll<HTMLElement>(
    data.key,
    history.timeline.length,
  );

  const isNote = mode === "note";
  const replyLocked = data.status === "CLOSED" && !isNote;
  const draft = isNote ? note : replyDraft;
  const latestDraft = useRef({ key: data.key, note, reply: replyDraft });
  useEffect(() => {
    latestDraft.current = { key: data.key, note, reply: replyDraft };
  }, [data.key, note, replyDraft]);
  const composer = useRef<HTMLTextAreaElement>(null);
  const submit = async () => {
    const message = draft.trim();
    if (!message || sending || replyLocked) return;
    try {
      await onSend(message, isNote);
    } catch {
      composer.current?.focus();
      return;
    }
    composer.current?.focus();
    const current = latestDraft.current;
    if (
      current.key !== data.key ||
      (isNote ? current.note : current.reply).trim() !== message
    )
      return;
    if (isNote) changeNote("");
    else onReplySent(message);
    setNoteSaved(false);
  };

  const promises = data.botPromises ?? [];
  const name = data.person?.name ?? "the customer";
  const firstName = data.person?.name?.split(" ")[0] ?? "the customer";
  const recipient = name === "the customer" ? "The customer" : firstName;
  const placeholder = isNote
    ? "Only the team sees this."
    : `${recipient} will see this reply.`;

  return (
    <div className={cn("flex min-h-0 flex-col", fill && "h-full")}>
      {data.handoffSummary && (
        <div className="border-b border-border bg-muted/40 px-4 py-3 text-sm sm:px-5">
          <p className="mb-1 font-medium">What the assistant passed on</p>
          <p className="whitespace-pre-line">{data.handoffSummary}</p>
          {promises.length > 0 && (
            <div className="mt-2">
              <p className="font-medium">What the assistant promised</p>
              <ul className="mt-1 list-disc space-y-0.5 pl-4 text-muted-foreground">
                {promises.map((p) => (
                  <li key={p}>{p}</li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
      <section
        aria-label="Messages"
        tabIndex={0}
        ref={scroll.container}
        onScroll={scroll.onScroll}
        className={cn(
          "min-h-0 overflow-y-auto",
          fill ? "flex-1" : "max-h-[60vh]",
        )}
      >
        {history.hasMore && (
          <div className="px-4 py-2 sm:px-5">
            <Button
              variant="outline"
              className="min-h-10"
              disabled={history.loading}
              onClick={() => void scroll.loadOlderAnchored(history.loadOlder)}
            >
              Load older messages
            </Button>
          </div>
        )}
        <div role="log" aria-label="Conversation">
          {history.timeline.length === 0 ? (
            <p className="px-4 py-3 text-sm text-muted-foreground sm:px-5">
              No messages yet.
            </p>
          ) : (
            <ul className="divide-y divide-border">
              {history.timeline.map((m) => (
                <Message key={m.id} item={m} />
              ))}
            </ul>
          )}
        </div>
      </section>

      <div
        className={cn(
          "space-y-3 border-t border-border p-4 sm:p-5",
          isNote && "bg-amber-50",
        )}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Segmented
            label="What you’re writing"
            value={mode}
            options={[
              { value: "reply", label: `Reply to ${firstName}` },
              { value: "note", label: "Private note" },
            ]}
            onChange={onModeChange}
          />
          <CaseInsertMenu
            replies={replies}
            suggested={suggested}
            all={helpArticles}
            onInsert={onInsert}
            onSelectReply={onSelectReply}
          />
        </div>
        {replyLocked && (
          <p
            id={CLOSED_HINT_ID}
            className="rounded-md border border-dashed border-border px-3 py-2 text-[13px] text-muted-foreground"
          >
            This request is closed, so the customer can&apos;t receive replies.
            Private notes are still allowed.
          </p>
        )}
        <Textarea
          ref={composer}
          aria-label={isNote ? "Private note" : "Reply to the customer"}
          aria-describedby={replyLocked ? CLOSED_HINT_ID : undefined}
          disabled={replyLocked}
          rows={fill ? 3 : 4}
          value={draft}
          placeholder={placeholder}
          onChange={(e) => {
            if (isNote) changeNote(e.target.value);
            else onReplyDraftChange(e.target.value);
          }}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
              e.preventDefault();
              void submit();
            }
          }}
          className="bg-card"
        />
        <CaseAttachments
          caseId={data.caseId}
          canUpload={data.status !== "CLOSED" && !isNote}
          uploadNote={
            <span className="inline-flex items-center gap-1 font-medium text-foreground">
              <Eye className="h-3 w-3" aria-hidden />
              Visible to the customer
            </span>
          }
        />
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-[13px] text-muted-foreground">
            {isNote && (
              <>
                Files can&apos;t be attached to a private note.{" "}
                {noteSaved && note
                  ? "Draft saved on this device."
                  : "Note drafts are saved on this device."}
              </>
            )}
          </p>
          <Button
            className="ml-auto min-h-10"
            onClick={() => void submit()}
            disabled={sending || replyLocked || !draft.trim()}
          >
            {isNote ? "Save note" : "Send reply"}
          </Button>
        </div>
      </div>
    </div>
  );
}

export const SETTLED_CASE = new Set(["RESOLVED", "CLOSED"]);

/** One case as the split pane and the case page both read it. */
export function useCaseData(caseKey: string) {
  const caseId = parseCaseKey(caseKey)?.id ?? caseKey;
  const { viewId } = usePaymentView();
  return useQuery({
    queryKey: supportKeys.workspace(caseId),
    queryFn: async (): Promise<CaseWorkspace> => {
      const res = await fetch(`/api/staff/support-inbox/${caseKey}`, {
        headers: paymentViewHeaders({ viewId, caseId: null }),
      });
      if (!res.ok) await throwSupportError(res, "support case load");
      return ((await res.json()) as { data: CaseWorkspace }).data;
    },
    // Each open reads, so that it is logged, whatever an earlier one left in the cache.
    refetchOnMount: "always",
    // The customer replies from their side; nothing pushes that here.
    refetchIntervalInBackground: false,
    refetchInterval: (q) =>
      q.state.data && SETTLED_CASE.has(q.state.data.status) ? false : 30_000,
  });
}

/**
 * The reply being typed on one case, kept on this device so that moving to
 * another case, going back or reloading never loses it. The caller is mounted
 * per case.
 */
export function useReplyDraft(caseKey: string) {
  const { viewerId } = useBackofficeCapability();
  const [stored, setStored] = useState(() => readDraft(viewerId, caseKey));
  const setDraft = useCallback(
    (next: string | ((current: string) => string)) => {
      // A plain value is stored even if the composer has gone, so a sent reply is cleared.
      if (typeof next === "string") writeDraft(viewerId, caseKey, next);
      setStored((current) => {
        const value = typeof next === "string" ? next : next(current);
        writeDraft(viewerId, caseKey, value);
        return value;
      });
    },
    [viewerId, caseKey],
  );
  const sent = useCallback(
    (message: string) => {
      clearSentDraft(viewerId, caseKey, message);
      setStored((current) => (current.trim() === message ? "" : current));
    },
    [viewerId, caseKey],
  );
  return [stored, setDraft, sent] as const;
}

/** The composer's state on one case: the mode, the kept reply and the saved replies. */
export function useCaseComposer(
  caseKey: string,
  data: CaseWorkspace | undefined,
  { reply, resolve }: ReturnType<typeof useCaseMutations>,
) {
  const [mode, setMode] = useState<ComposerMode>("reply");
  const [replyDraft, setReplyDraft, replySent] = useReplyDraft(caseKey);
  const insert = (text: string) => {
    setMode("reply");
    setReplyDraft((d) => (d.trim() ? `${d.trimEnd()}\n\n${text}` : text));
  };
  const selectReplyMacro = async (macro: {
    body: string;
    thenStatus?: "RESOLVED";
  }) => {
    if (!macro.thenStatus) {
      insert(macro.body);
      return;
    }
    // On an open case the reply is the resolution note, one write; on a resolved one it answers as a reply.
    try {
      if (data?.status === "RESOLVED")
        await reply.mutateAsync({ message: macro.body, note: false });
      else await resolve.mutateAsync(macro.body);
    } catch {
      insert(macro.body);
    }
  };
  return {
    mode,
    setMode,
    replyDraft,
    setReplyDraft,
    replySent,
    insert,
    selectReplyMacro,
  };
}
