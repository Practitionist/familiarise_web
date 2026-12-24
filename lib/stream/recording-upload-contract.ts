import { z } from "zod";

import type { FileErrorCode } from "@/lib/documents/file-errors";
import type { ConsentRegime } from "@/lib/stream/recording-consent-contract";
import {
  contentFingerprintSchema,
  UPLOAD_MAX_BYTES,
  uploadRejectReasonSchema,
} from "@/lib/storage/multipart-contract";

/**
 * The recording-only part of `/api/stream/recordings/uploads`: opening a
 * session for an ended session and the verify result. The session routes
 * share `lib/storage/multipart-contract.ts`. Client-safe.
 */

export const UPLOAD_CONTENT_TYPE = "video/mp4";

export const openUploadBodySchema = z.object({
  occurrenceId: z.string().min(1).max(64),
  // Postgres text cannot hold NUL; any other character is a valid file name.
  originalName: z
    .string()
    .trim()
    .min(1)
    .max(255)
    .refine((name) => !name.includes("\u0000")),
  sizeBytes: z.number().int().min(1).max(UPLOAD_MAX_BYTES),
  attested: z.boolean(),
  contentFingerprint: contentFingerprintSchema,
});
export type OpenUploadBody = z.infer<typeof openUploadBodySchema>;

export const verifyResultSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("DONE"), recordingId: z.string() }),
  z.object({ status: z.literal("REJECTED"), reason: uploadRejectReasonSchema }),
]);
export type VerifyResult = z.infer<typeof verifyResultSchema>;

/** What the host's recordings page knows about uploading to one session. */
export interface UploadSlot {
  ordinal: number;
  occurrenceId: string;
  regime: ConsentRegime;
  /** Why an upload would be refused now; null when it may start. */
  refusal: FileErrorCode | null;
  hasRecording: boolean;
  /** The caller's own open or assembling upload for the session. */
  liveUploadId: string | null;
  /** Uploaded recordings the session holds, and how many it may hold. */
  uploadedCount: number;
  uploadLimit: number;
  /** The session's retention deadline, after which nothing can be added; null while it has none. */
  addUntil: string | null;
}
