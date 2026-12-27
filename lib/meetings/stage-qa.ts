import { z } from "zod";

import { STREAM_PUBLISH_PERMISSIONS } from "@/lib/stream/video-contracts";

export const MAX_STAGE_QUESTION_LENGTH = 280;
export const MAX_STAGE_CHAT_LENGTH = 1000;
export const MAX_STAGE_ANSWER_LENGTH = 500;

export const ALLOWED_CHAT_EMOJIS = [
  "👍",
  "❤️",
  "😂",
  "🎉",
  "🙏",
  "👀",
] as const;
export type ChatReactionEmoji = (typeof ALLOWED_CHAT_EMOJIS)[number];
export const chatReactionEmojiSchema = z.enum(ALLOWED_CHAT_EMOJIS);

export const STAGE_QA_EVENT_TYPES = {
  QUESTION_ASKED: "familiarise.qa.question",
  QUESTION_UPDATED: "familiarise.qa.question_updated",
  BANNER_PINNED: "familiarise.qa.pin",
  BANNER_UNPINNED: "familiarise.qa.unpin",
  CHAT_MESSAGE_SENT: "familiarise.chat.message",
  CHAT_MESSAGE_UPDATED: "familiarise.chat.message_updated",
  STAGE_CHANGED: "familiarise.stage.changed",
  ROOM_LOCK_CHANGED: "familiarise.room.lock_changed",
} as const;

export type StageQaEventType =
  (typeof STAGE_QA_EVENT_TYPES)[keyof typeof STAGE_QA_EVENT_TYPES];

/** What a host sends to bring someone on stage or take them off; a revoke with no list takes every publish right. */
export const stageRequestSchema = z.object({
  targetUserId: z.string().trim().min(1, "targetUserId is required"),
  action: z.enum(["grant", "revoke"]),
  permissions: z.array(z.enum(STREAM_PUBLISH_PERMISSIONS)).min(1).optional(),
});

export const stageHoldersSchema = z.object({ userIds: z.array(z.string()) });

/**
 * The room event that says a person's place on the stage changed: a host answered
 * their request or took them off (`grant`, `revoke`), or they took the request back (`lower`).
 */
export const stageChangedEventSchema = z.object({
  type: z.literal(STAGE_QA_EVENT_TYPES.STAGE_CHANGED),
  targetUserId: z.string().min(1),
  action: z.enum(["grant", "revoke", "lower"]).optional(),
  /** The rights a host gave or took; absent when the person asked for themselves. */
  permissions: z.array(z.string()).optional(),
});

/** What a host sends to lock or unlock a class room. */
export const roomLockRequestSchema = z.object({ locked: z.boolean() });

/** Whether a class room is locked, as anyone in it may read. */
export const roomLockSchema = z.object({ locked: z.boolean() });

/** What `GET …/lock` answers. Support crew hold no seat, so only a host brings them on, also in an open room. */
export const roomLockReadSchema = roomLockSchema.extend({
  needsHost: z.boolean().default(false),
});

/** What a host's lock or unlock answers. */
export const roomLockAnswerSchema = roomLockSchema.extend({
  /** False when the room already was as asked. */
  changed: z.boolean(),
  /** Learners Stream has not confirmed as silent; locking again tries them again. */
  stillHeard: z.array(z.string()),
});

/** The room event that says a host locked or unlocked the class room. */
export const roomLockChangedEventSchema = roomLockSchema.extend({
  type: z.literal(STAGE_QA_EVENT_TYPES.ROOM_LOCK_CHANGED),
});

/** What a class learner's request to be heard and seen answers: they may at once, or they raise a hand. */
export const speakAnswerSchema = z.discriminatedUnion("outcome", [
  z.object({
    outcome: z.literal("granted"),
    permissions: z.array(z.enum(STREAM_PUBLISH_PERMISSIONS)),
  }),
  z.object({ outcome: z.literal("raise_hand") }),
]);

/** Why a request to be heard is refused, as `reason` in the error body. */
export const SPEAK_REFUSALS = {
  NOT_A_CLASS: "not_a_class",
  HEARD_BY_ROLE: "heard_by_role",
  NOT_LIVE: "not_live",
  RECORDING_CONSENT_NEEDED: "recording_consent_needed",
  ACCESS_ENDED: "access_ended",
} as const;

/** Retain room Q&A and live chat state in Redis for 24 hours across reloads and late joins. */
export const STAGE_QUESTION_TTL_SECONDS = 60 * 60 * 24;
export const STAGE_QUESTION_TTL_MS = STAGE_QUESTION_TTL_SECONDS * 1000;

export const stageQuestionSchema = z.object({
  id: z.string().min(1),
  text: z.string().min(1).max(MAX_STAGE_QUESTION_LENGTH),
  authorId: z.string().min(1),
  authorName: z.string().min(1).max(120),
  authorRole: z.enum(["host", "participant"]),
  createdAt: z.string().min(1),
  upvoterIds: z.array(z.string()).default([]),
  status: z.enum(["open", "answered"]).default("open"),
  answerText: z.string().nullable().optional(),
  answeredByName: z.string().nullable().optional(),
  answeredAt: z.string().nullable().optional(),
});

export type StageQuestion = z.infer<typeof stageQuestionSchema>;

export const stageChatMessageSchema = z.object({
  id: z.string().min(1),
  text: z.string().min(1).max(MAX_STAGE_CHAT_LENGTH),
  authorId: z.string().min(1),
  authorName: z.string().min(1).max(120),
  authorRole: z.enum(["host", "participant"]),
  createdAt: z.string().min(1),
  reactions: z.record(z.string(), z.array(z.string())).default({}),
  streamMessageId: z.string().nullable().optional(),
});

export type StageChatMessage = z.infer<typeof stageChatMessageSchema>;

export interface StagePinnedBanner {
  questionId: string;
  text: string;
  authorId: string;
  authorName: string;
  authorRole: "host" | "participant";
  pinnedByUserId: string;
  pinnedAt: string;
}

export const qaActionRequestSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("ask"),
    text: z
      .string()
      .trim()
      .min(1, "Question cannot be empty")
      .max(
        MAX_STAGE_QUESTION_LENGTH,
        `Question cannot exceed ${MAX_STAGE_QUESTION_LENGTH} characters`,
      ),
  }),
  z.object({
    action: z.literal("toggle_upvote"),
    questionId: z.string().trim().min(1, "questionId is required"),
  }),
  z.object({
    action: z.literal("answer"),
    questionId: z.string().trim().min(1, "questionId is required"),
    answerText: z
      .string()
      .trim()
      .max(
        MAX_STAGE_ANSWER_LENGTH,
        `Answer cannot exceed ${MAX_STAGE_ANSWER_LENGTH} characters`,
      )
      .optional(),
  }),
  z.object({
    action: z.literal("reopen"),
    questionId: z.string().trim().min(1, "questionId is required"),
  }),
  z.object({
    action: z.literal("pin"),
    questionId: z.string().trim().min(1, "questionId is required"),
  }),
  z.object({
    action: z.literal("unpin"),
  }),
  z.object({
    action: z.literal("send_chat"),
    text: z
      .string()
      .trim()
      .min(1, "Message cannot be empty")
      .max(
        MAX_STAGE_CHAT_LENGTH,
        `Message cannot exceed ${MAX_STAGE_CHAT_LENGTH} characters`,
      ),
  }),
  z.object({
    action: z.literal("toggle_reaction"),
    messageId: z.string().trim().min(1, "messageId is required"),
    emoji: chatReactionEmojiSchema,
  }),
]);

export function stageQuestionRedisKey(
  callId: string,
  questionId: string,
): string {
  return `stage-qa:${callId}:${questionId}`;
}

export function stageQuestionUpvotersKey(
  callId: string,
  questionId: string,
): string {
  return `stage-qa:${callId}:${questionId}:upvoters`;
}

export function stageQuestionIndexRedisKey(callId: string): string {
  return `stage-qa:${callId}:index`;
}

export function stageChatRedisKey(callId: string, messageId: string): string {
  return `stage-chat:${callId}:${messageId}`;
}

export function stageChatReactionKey(
  callId: string,
  messageId: string,
  emoji: string,
): string {
  return `stage-chat:${callId}:${messageId}:rxn:${emoji}`;
}

export function stageChatIndexRedisKey(callId: string): string {
  return `stage-chat:${callId}:index`;
}

function parseRawJson(raw: unknown): unknown {
  if (!raw) return null;
  if (typeof raw !== "string") return raw;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

export function parseStoredStageQuestion(raw: unknown): StageQuestion | null {
  const parsed = stageQuestionSchema.safeParse(parseRawJson(raw));
  return parsed.success ? parsed.data : null;
}

export function parseStoredStageChatMessage(
  raw: unknown,
): StageChatMessage | null {
  const parsed = stageChatMessageSchema.safeParse(parseRawJson(raw));
  return parsed.success ? parsed.data : null;
}

export type QaActionRequest = z.infer<typeof qaActionRequestSchema>;

export function canManageStageBanner(
  role: "host" | "participant" | null | undefined,
): boolean {
  return role === "host";
}

export function normalizeStageBannerFromCustomData(
  custom: Record<string, unknown> | undefined | null,
): StagePinnedBanner | null {
  if (!custom || typeof custom !== "object") return null;
  const raw = custom.activeStageBanner;
  if (!raw || typeof raw !== "object") return null;
  const candidate = raw as Record<string, unknown>;
  if (
    typeof candidate.questionId !== "string" ||
    typeof candidate.text !== "string" ||
    typeof candidate.authorId !== "string" ||
    typeof candidate.authorName !== "string"
  ) {
    return null;
  }
  return {
    questionId: candidate.questionId,
    text: candidate.text,
    authorId: candidate.authorId,
    authorName: candidate.authorName,
    authorRole: candidate.authorRole === "host" ? "host" : "participant",
    pinnedByUserId:
      typeof candidate.pinnedByUserId === "string"
        ? candidate.pinnedByUserId
        : candidate.authorId,
    pinnedAt:
      typeof candidate.pinnedAt === "string"
        ? candidate.pinnedAt
        : new Date().toISOString(),
  };
}
