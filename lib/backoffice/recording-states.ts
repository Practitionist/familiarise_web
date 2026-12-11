/**
 * The Recordings list's shapes and words, shared by the route that answers it
 * and the screen that parses it. Client-safe: no Prisma queries here.
 */

import {
  AppointmentsType,
  MultipartUploadPurpose,
  MultipartUploadStatus,
  RecordingRemovalReason,
  RecordingStatus,
} from "@prisma/client";
import { z } from "zod";

import type { Tone } from "@/lib/ui/tone";

export const RECORDING_TABS = ["needs-attention", "all"] as const;
export type RecordingTab = (typeof RECORDING_TABS)[number];
/** The list opens on what an operator must act on. */
export const DEFAULT_RECORDING_TAB: RecordingTab = "needs-attention";

export const RECORDINGS_PAGE_SIZE = 50;

export const RECORDING_ATTENTIONS = [
  "FAILED",
  "COPY_EXPIRING",
  "NEAR_ATTEMPT_CAP",
  "UPLOAD_REJECTED",
  "UPLOAD_STALLED",
] as const;
export type RecordingAttention = (typeof RECORDING_ATTENTIONS)[number];

const person = z
  .object({
    id: z.string().nullable(),
    name: z.string().nullable(),
    email: z.string().nullable(),
  })
  .nullable();

const common = {
  id: z.string(),
  /** The booking the session belongs to; null for a file uploaded for a product. */
  session: z
    .object({
      id: z.string(),
      type: z.nativeEnum(AppointmentsType),
      title: z.string(),
    })
    .nullable(),
  sessionAt: z.string().nullable(),
  /** The session's expert for a recording; whoever uploaded it for an upload. */
  host: person,
  /** When the recording was made, or the upload started. */
  recordedAt: z.string().nullable(),
  /** Why the row needs a person; null when it does not. */
  attention: z.enum(RECORDING_ATTENTIONS).nullable(),
  /** The stored failure or rejection, with every link and file path cut out. */
  error: z.string().nullable(),
};

export const recordingListRowSchema = z.discriminatedUnion("kind", [
  z.object({
    ...common,
    kind: z.literal("recording"),
    status: z.nativeEnum(RecordingStatus),
    removalReason: z.nativeEnum(RecordingRemovalReason).nullable(),
  }),
  z.object({
    ...common,
    kind: z.literal("upload"),
    status: z.nativeEnum(MultipartUploadStatus),
    purpose: z.nativeEnum(MultipartUploadPurpose),
    fileName: z.string(),
  }),
]);
export type RecordingListRow = z.infer<typeof recordingListRowSchema>;

export const recordingListSchema = z.object({
  rows: z.array(recordingListRowSchema),
  total: z.number().int().nonnegative(),
  page: z.number().int().positive(),
  pageSize: z.number().int().positive(),
});
export type RecordingList = z.infer<typeof recordingListSchema>;

export interface RecordingState {
  label: string;
  tone: Tone;
}

const RECORDING_STATE: Record<RecordingStatus, RecordingState> = {
  RECORDING: { label: "Recording now", tone: "info" },
  PROCESSING: { label: "Being processed", tone: "info" },
  READY: { label: "Ready, not yet saved to our storage", tone: "caution" },
  TRANSFERRING: { label: "Being saved to our storage", tone: "info" },
  AVAILABLE: { label: "Saved", tone: "success" },
  FAILED: { label: "Failed", tone: "critical" },
  EXPIRED: { label: "Removed", tone: "neutral" },
};

const UPLOAD_STATE: Record<MultipartUploadStatus, RecordingState> = {
  OPEN: { label: "Uploading", tone: "info" },
  ASSEMBLED: { label: "Uploaded, being checked", tone: "info" },
  DONE: { label: "Upload finished", tone: "success" },
  REJECTED: { label: "Upload rejected", tone: "critical" },
  ABORTED: { label: "Upload cancelled", tone: "neutral" },
};

/** A row's stored status in plain words, for a recording or an upload. */
export function recordingState(
  row:
    | { kind: "recording"; status: RecordingStatus }
    | { kind: "upload"; status: MultipartUploadStatus },
): RecordingState {
  return row.kind === "recording"
    ? RECORDING_STATE[row.status]
    : UPLOAD_STATE[row.status];
}

const ATTENTION_WORDS: Record<RecordingAttention, string> = {
  FAILED: "The recording failed",
  COPY_EXPIRING:
    "The video provider deletes its copy within 3 days and ours is not saved yet",
  NEAR_ATTEMPT_CAP: "Saving it has failed several times and will soon stop",
  UPLOAD_REJECTED: "The uploaded file did not pass its check",
  UPLOAD_STALLED: "The upload did not finish in time",
};

const REMOVAL_WORDS: Record<RecordingRemovalReason, string> = {
  EXPERT_DELETED: "Deleted by the expert",
  RETENTION: "Kept for its full period, then removed",
  DECLINED: "Recording consent was declined",
  COPY_LAPSED: "The video provider's copy lapsed before ours was saved",
  SUPPORT_ACTION: "Removed by support",
  ORG_ACTION: "Removed by the organisation",
};

/** The line under the state: why the row needs a person, else why it was removed. */
export function recordingStateDetail(row: RecordingListRow): string | null {
  if (row.attention) return ATTENTION_WORDS[row.attention];
  if (row.kind === "recording" && row.removalReason) {
    return REMOVAL_WORDS[row.removalReason];
  }
  return null;
}
