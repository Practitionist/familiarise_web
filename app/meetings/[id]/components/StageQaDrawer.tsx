"use client";

import { useMemo, useState, type FormEvent } from "react";
import { ThumbsUp } from "lucide-react";
import {
  MAX_STAGE_ANSWER_LENGTH,
  MAX_STAGE_QUESTION_LENGTH,
  type StagePinnedBanner,
  type StageQuestion,
} from "@/lib/meetings/stage-qa";
import { cn } from "@/utils/tailwind";

import { PanelInput } from "./PanelInput";
import { FOCUS, roomButton } from "./ui";

interface StageQaDrawerProps {
  questions: StageQuestion[];
  activeBanner: StagePinnedBanner | null;
  isHost: boolean;
  currentUserId?: string;
  onAskQuestion: (text: string) => Promise<boolean>;
  onToggleUpvote: (questionId: string) => Promise<void>;
  onAnswerQuestion: (
    questionId: string,
    answerText?: string,
  ) => Promise<boolean>;
  onReopenQuestion: (questionId: string) => Promise<void>;
  onPinQuestion: (question: StageQuestion) => Promise<void>;
  onUnpinQuestion: () => Promise<void>;
  isSubmitting: boolean;
  error?: string | null;
}

type QaFilter = "all" | "open" | "answered";
type QaSort = "popular" | "recent";

const FILTERS: { id: QaFilter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "open", label: "Open" },
  { id: "answered", label: "Answered" },
];

const textAction = cn(
  "min-h-10 rounded-lg text-[0.9375rem] font-bold underline underline-offset-4 disabled:opacity-60",
  FOCUS,
);

export function StageQaDrawer({
  questions,
  activeBanner,
  isHost,
  currentUserId,
  onAskQuestion,
  onToggleUpvote,
  onAnswerQuestion,
  onReopenQuestion,
  onPinQuestion,
  onUnpinQuestion,
  isSubmitting,
  error: externalError = null,
}: Readonly<StageQaDrawerProps>) {
  const [draft, setDraft] = useState("");
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [filter, setFilter] = useState<QaFilter>("all");
  const [sortBy, setSortBy] = useState<QaSort>("popular");
  const [replyingToId, setReplyingToId] = useState<string | null>(null);
  const [replyDraft, setReplyDraft] = useState("");

  const filteredQuestions = useMemo(() => {
    const subset = questions.filter((q) => {
      if (filter === "open") return q.status !== "answered";
      if (filter === "answered") return q.status === "answered";
      return true;
    });

    return [...subset].sort((a, b) => {
      if (sortBy === "popular") {
        const diff = (b.upvoterIds?.length ?? 0) - (a.upvoterIds?.length ?? 0);
        if (diff !== 0) return diff;
      }
      return a.createdAt.localeCompare(b.createdAt);
    });
  }, [questions, filter, sortBy]);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = draft.trim();
    if (!trimmed || isSubmitting) return;
    setSubmitError(null);
    try {
      const ok = await onAskQuestion(trimmed);
      if (ok) {
        setDraft("");
      }
    } catch (err) {
      setSubmitError(
        err instanceof Error
          ? err.message
          : "Could not send question right now.",
      );
    }
  };

  const handleReplySubmit = async (e: FormEvent, questionId: string) => {
    e.preventDefault();
    if (isSubmitting) return;
    const text = replyDraft.trim();
    const ok = await onAnswerQuestion(questionId, text || undefined);
    if (ok) {
      setReplyDraft("");
      setReplyingToId(null);
    }
  };

  const visibleError = externalError ?? submitError;

  return (
    <div data-testid="stage-qa-drawer" className="flex min-h-0 flex-1 flex-col">
      {questions.length > 0 && (
        <div className="flex flex-wrap items-center gap-x-4 border-b border-white/15 px-4 py-1">
          {FILTERS.map((option) => (
            <button
              key={option.id}
              type="button"
              aria-pressed={filter === option.id}
              onClick={() => setFilter(option.id)}
              className={cn(
                "min-h-11 rounded-lg font-semibold text-zinc-300 aria-pressed:text-white aria-pressed:underline aria-pressed:decoration-2 aria-pressed:underline-offset-8",
                FOCUS,
              )}
            >
              {option.label}
            </button>
          ))}
          <button
            type="button"
            onClick={() =>
              setSortBy((prev) => (prev === "popular" ? "recent" : "popular"))
            }
            className={cn(
              "ml-auto min-h-11 rounded-lg text-sm font-semibold text-zinc-300 underline underline-offset-4",
              FOCUS,
            )}
          >
            {sortBy === "popular" ? "Most wanted first" : "Oldest first"}
          </button>
        </div>
      )}

      <section
        className="min-h-0 flex-1 overflow-y-auto px-4"
        // Scrolls, so the keyboard must be able to reach it.
        tabIndex={0}
        aria-label="Question list"
      >
        {filteredQuestions.length === 0 && (
          <div className="py-4">
            <p className="font-bold">
              {questions.length === 0
                ? "No questions yet"
                : `No ${filter} questions`}
            </p>
            {questions.length === 0 && (
              <p className="mt-1 text-zinc-300">
                {isHost
                  ? "Write one down here so it isn’t forgotten. You can show one on the screen for everyone."
                  : "Write one down here so it isn’t forgotten. Your expert can show it on the screen."}
              </p>
            )}
          </div>
        )}
        <ul className="[&>li+li]:border-t [&>li]:border-white/15">
          {filteredQuestions.map((q) => {
            const isPinned = activeBanner?.questionId === q.id;
            const upvoteCount = q.upvoterIds?.length ?? 0;
            const upvotedByMe = Boolean(
              currentUserId && q.upvoterIds?.includes(currentUserId),
            );
            const isAnswered = q.status === "answered";
            const isReplying = replyingToId === q.id;

            return (
              <li key={q.id} className="flex gap-3 py-4">
                <button
                  type="button"
                  disabled={isSubmitting}
                  onClick={() => onToggleUpvote(q.id)}
                  aria-pressed={upvotedByMe}
                  aria-label={`Ask this too, ${upvoteCount} so far`}
                  className={cn(
                    "grid h-14 w-12 shrink-0 place-items-center content-center rounded-xl text-sm font-bold disabled:opacity-60",
                    upvotedByMe ? "rm-silver text-zinc-950" : "rm-btn",
                    FOCUS,
                  )}
                >
                  <ThumbsUp aria-hidden className="h-4 w-4" />
                  <span className="tabular-nums">{upvoteCount}</span>
                </button>
                <div className="min-w-0 flex-1">
                  <p className="font-semibold leading-snug [overflow-wrap:anywhere]">
                    {q.text}
                  </p>
                  <p className="mt-1 text-sm text-zinc-300">
                    {q.authorName}
                    {q.authorRole === "host" && ", expert"}
                    {isPinned && ". On the screen now"}
                    {isAnswered && ". Answered"}
                  </p>

                  {q.answerText && (
                    <div className="mt-2 border-l-2 border-white/30 pl-3">
                      <p className="text-sm font-semibold">
                        {q.answeredByName ?? "Host"}
                      </p>
                      <p className="[overflow-wrap:anywhere]">{q.answerText}</p>
                    </div>
                  )}

                  {isHost && isReplying && (
                    <form
                      onSubmit={(e) => handleReplySubmit(e, q.id)}
                      className="mt-2 flex flex-wrap items-center gap-2"
                    >
                      <input
                        type="text"
                        aria-label="Your reply"
                        value={replyDraft}
                        onChange={(e) => setReplyDraft(e.target.value)}
                        maxLength={MAX_STAGE_ANSWER_LENGTH}
                        placeholder="Write a short reply"
                        className={cn(
                          "h-11 w-full min-w-0 rounded-xl border-[1.5px] border-zinc-500 bg-black px-3 text-base placeholder:text-zinc-300",
                          FOCUS,
                        )}
                      />
                      <button
                        type="submit"
                        disabled={isSubmitting}
                        className={roomButton("main", "min-h-10 px-4 py-1.5")}
                      >
                        Save
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setReplyingToId(null);
                          setReplyDraft("");
                        }}
                        className={textAction}
                      >
                        Cancel
                      </button>
                    </form>
                  )}

                  {isHost && (
                    <p className="mt-1 flex flex-wrap gap-x-4">
                      {isAnswered ? (
                        <button
                          type="button"
                          disabled={isSubmitting}
                          onClick={() => onReopenQuestion(q.id)}
                          className={textAction}
                        >
                          Open again
                        </button>
                      ) : (
                        <>
                          <button
                            type="button"
                            disabled={isSubmitting}
                            aria-expanded={isReplying}
                            onClick={() => {
                              setReplyingToId(isReplying ? null : q.id);
                              setReplyDraft(q.answerText ?? "");
                            }}
                            className={textAction}
                          >
                            Reply
                          </button>
                          <button
                            type="button"
                            disabled={isSubmitting}
                            onClick={() => onAnswerQuestion(q.id)}
                            className={textAction}
                          >
                            Mark answered
                          </button>
                        </>
                      )}
                      <button
                        type="button"
                        disabled={isSubmitting}
                        onClick={() =>
                          isPinned ? onUnpinQuestion() : onPinQuestion(q)
                        }
                        className={textAction}
                      >
                        {isPinned ? "Take off the screen" : "Show on screen"}
                      </button>
                    </p>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      </section>

      <PanelInput
        label="Ask a question"
        value={draft}
        onChange={setDraft}
        maxLength={MAX_STAGE_QUESTION_LENGTH}
        onSubmit={handleSubmit}
        disabled={!draft.trim() || isSubmitting}
        error={visibleError}
      />
    </div>
  );
}
