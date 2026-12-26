"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { SmilePlus } from "lucide-react";
import {
  ALLOWED_CHAT_EMOJIS,
  MAX_STAGE_CHAT_LENGTH,
  type ChatReactionEmoji,
  type StageChatMessage,
} from "@/lib/meetings/stage-qa";
import { cn } from "@/utils/tailwind";

import { PanelInput } from "./PanelInput";
import { FOCUS } from "./ui";

interface StageChatDrawerProps {
  messages: StageChatMessage[];
  currentUserId?: string;
  onSendMessage: (text: string) => Promise<boolean>;
  onToggleReaction: (
    messageId: string,
    emoji: ChatReactionEmoji,
  ) => Promise<void>;
  isSubmitting: boolean;
  error?: string | null;
}

const URL_SPLIT_PATTERN = /(https?:\/\/[^\s]+)/g;

function renderMessageTextWithLinks(text: string) {
  const parts = text.split(URL_SPLIT_PATTERN);
  let offset = 0;
  return parts.map((part) => {
    const startOffset = offset;
    offset += part.length;
    if (/^https?:\/\/[^\s]+$/.test(part)) {
      return (
        <a
          key={`link-${startOffset}-${part}`}
          href={part}
          target="_blank"
          rel="noopener noreferrer"
          className="break-all underline underline-offset-4"
        >
          {part}
        </a>
      );
    }
    return <span key={`text-${startOffset}`}>{part}</span>;
  });
}

function formatMessageTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

export function StageChatDrawer({
  messages,
  currentUserId,
  onSendMessage,
  onToggleReaction,
  isSubmitting,
  error: externalError = null,
}: Readonly<StageChatDrawerProps>) {
  const [draft, setDraft] = useState("");
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [openPickerForId, setOpenPickerForId] = useState<string | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages.length]);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = draft.trim();
    if (!trimmed || isSubmitting) return;
    setSubmitError(null);
    try {
      const ok = await onSendMessage(trimmed);
      if (ok) {
        setDraft("");
      }
    } catch (err) {
      setSubmitError(
        err instanceof Error
          ? err.message
          : "Could not send message right now.",
      );
    }
  };

  const visibleError = externalError ?? submitError;

  return (
    <div
      data-testid="stage-chat-drawer"
      className="flex min-h-0 flex-1 flex-col"
    >
      <section
        className="min-h-0 flex-1 overflow-y-auto p-4"
        // Scrolls, so the keyboard must be able to reach it.
        tabIndex={0}
        aria-label="Messages"
      >
        {messages.length === 0 && (
          <>
            <p className="font-bold">No messages yet</p>
            <p className="mt-1 text-zinc-300">
              Share a link or a quick note with everyone here.
            </p>
          </>
        )}
        <ul className="space-y-5">
          {messages.map((msg) => {
            const reactions = Object.entries(msg.reactions ?? {}).filter(
              ([, userIds]) => userIds.length > 0,
            );
            const isPickerOpen = openPickerForId === msg.id;

            return (
              <li key={msg.id}>
                <p className="text-sm text-zinc-300">
                  <b className="text-white">{msg.authorName}</b>
                  {msg.authorRole === "host" && ", expert"} at{" "}
                  {formatMessageTime(msg.createdAt)}
                </p>
                <p className="mt-1 whitespace-pre-wrap [overflow-wrap:anywhere]">
                  {renderMessageTextWithLinks(msg.text)}
                </p>
                <div className="mt-1 flex flex-wrap items-center gap-1.5">
                  {reactions.map(([emoji, userIds]) => (
                    <button
                      key={emoji}
                      type="button"
                      aria-pressed={Boolean(
                        currentUserId && userIds.includes(currentUserId),
                      )}
                      aria-label={`${emoji} ${userIds.length}`}
                      onClick={() =>
                        onToggleReaction(msg.id, emoji as ChatReactionEmoji)
                      }
                      className={cn(
                        "inline-flex min-h-10 items-center gap-1 rounded-full border border-zinc-600 px-3 text-sm aria-pressed:border-white aria-pressed:bg-white/15",
                        FOCUS,
                      )}
                    >
                      <span>{emoji}</span>
                      <span className="tabular-nums">{userIds.length}</span>
                    </button>
                  ))}
                  <button
                    type="button"
                    aria-label="React to message"
                    aria-expanded={isPickerOpen}
                    onClick={() =>
                      setOpenPickerForId(isPickerOpen ? null : msg.id)
                    }
                    className={cn(
                      "inline-flex min-h-10 items-center gap-1.5 rounded-lg text-sm font-semibold text-zinc-300 underline underline-offset-4",
                      FOCUS,
                    )}
                  >
                    <SmilePlus aria-hidden className="h-4 w-4" />
                    React
                  </button>
                </div>

                {isPickerOpen && (
                  <fieldset className="m-0 mt-1 flex flex-wrap items-center gap-1 rounded-xl border border-zinc-600 bg-black p-1">
                    <legend className="sr-only">Quick emoji reactions</legend>
                    {ALLOWED_CHAT_EMOJIS.map((emoji) => (
                      <button
                        key={emoji}
                        type="button"
                        aria-pressed={Boolean(
                          currentUserId &&
                          msg.reactions?.[emoji]?.includes(currentUserId),
                        )}
                        onClick={async () => {
                          setOpenPickerForId(null);
                          await onToggleReaction(msg.id, emoji);
                        }}
                        className={cn(
                          "h-10 w-10 rounded-lg hover:bg-white/10 aria-pressed:bg-white/20",
                          FOCUS,
                        )}
                      >
                        {emoji}
                      </button>
                    ))}
                  </fieldset>
                )}
              </li>
            );
          })}
        </ul>
        <div ref={bottomRef} />
      </section>

      <p className="px-4 pb-2 text-sm text-zinc-300">
        Messages stay in this booking’s chat.
      </p>
      <PanelInput
        label="Write a message"
        value={draft}
        onChange={setDraft}
        maxLength={MAX_STAGE_CHAT_LENGTH}
        onSubmit={handleSubmit}
        disabled={!draft.trim() || isSubmitting}
        error={visibleError}
      />
    </div>
  );
}
