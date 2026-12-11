import * as z from "zod";

import { MP4_PROBE_REASONS } from "@/lib/storage/mp4-probe";

/**
 * The wire contract of a browser multipart upload session, shared by every
 * route that serves one (recordings, product files) and the browser client.
 * Client-safe.
 */

/** Every non-final part is exactly this size (R2 requires equal parts); 128 of them make 2 GiB. */
export const UPLOAD_PART_SIZE_BYTES = 16 * 1024 * 1024;
const UPLOAD_MAX_PARTS = 128;
export const UPLOAD_MAX_BYTES = UPLOAD_PART_SIZE_BYTES * UPLOAD_MAX_PARTS;
export const MAX_PARTS_PER_PRESIGN = 20;

const UPLOAD_STATUSES = [
  "OPEN",
  "ASSEMBLED",
  "DONE",
  "REJECTED",
  "ABORTED",
] as const;

/** Why the server refused the assembled file: a probe reason, or bytes that do not match the declared size. */
const UPLOAD_REJECT_REASONS = [...MP4_PROBE_REASONS, "SIZE_MISMATCH"] as const;
export const uploadRejectReasonSchema = z.enum(UPLOAD_REJECT_REASONS);
export type UploadRejectReason = z.infer<typeof uploadRejectReasonSchema>;

/** `fileFingerprint` of the file the browser holds: SHA-256 as 64 lowercase hex characters. */
export const contentFingerprintSchema = z.string().regex(/^[0-9a-f]{64}$/);

export const presignPartsBodySchema = z.object({
  partNumbers: z
    .array(z.number().int().min(1).max(UPLOAD_MAX_PARTS))
    .min(1)
    .max(MAX_PARTS_PER_PRESIGN)
    .refine((n) => new Set(n).size === n.length, "duplicate part number"),
  /** Parts are signed only for the file the session was opened with. */
  contentFingerprint: contentFingerprintSchema,
});

export const uploadSessionSchema = z.object({
  id: z.string(),
  status: z.enum(UPLOAD_STATUSES),
  originalName: z.string(),
  sizeBytes: z.number().int(),
  partSizeBytes: z.number().int(),
  partCount: z.number().int(),
  expiresAt: z.string(),
  /** Part numbers R2 already holds; empty unless the session is OPEN. */
  uploadedPartNumbers: z.array(z.number().int()),
  rejectReason: uploadRejectReasonSchema.nullable(),
  /** Set on a finished recording upload; null for any other purpose. */
  recordingId: z.string().nullable(),
  /** Null when the row holds none; such a session cannot be resumed. */
  contentFingerprint: z.string().nullable(),
});
export type UploadSessionView = z.infer<typeof uploadSessionSchema>;

export const presignedPartsSchema = z.object({
  parts: z.array(z.object({ partNumber: z.number().int(), url: z.string() })),
});

export const completeResultSchema = z.object({
  status: z.literal("ASSEMBLED"),
});

export const cancelResultSchema = z.object({ status: z.literal("ABORTED") });

const CODEC_NAMES: Record<string, string> = {
  hvc1: "HEVC (H.265)",
  hev1: "HEVC (H.265)",
  av01: "AV1",
  vp09: "VP9",
};

/** The rejected row's reason and the fix. */
export function uploadRejectCopy(
  reason: UploadRejectReason,
  codec?: string,
): string {
  const named = codec ? (CODEC_NAMES[codec] ?? codec) : null;
  switch (reason) {
    case "NOT_MP4":
      return "This isn't an MP4 file. Export it as an H.264 MP4.";
    case "NO_VIDEO_TRACK":
      return "This file has no video. Export the recording as an H.264 MP4.";
    case "UNSUPPORTED_VIDEO_CODEC":
      return `This file is ${named ?? "in a video format we can't play"}. Export it as H.264 MP4.`;
    case "UNSUPPORTED_AUDIO_CODEC":
      return `Its audio is ${named ?? "in a format we can't play"}. Export it with AAC audio.`;
    case "ENCRYPTED":
      return "This file is copy-protected. Export an unprotected H.264 MP4.";
    case "MOOV_TOO_LARGE":
      return "We couldn't reach this file's index: it is too large or too far into the file. Export it again as an H.264 MP4 with fast start.";
    case "TRUNCATED":
      return "This file is incomplete or damaged. Export it again and retry.";
    case "SIZE_MISMATCH":
      return "The uploaded file didn't match its size. Upload it again.";
  }
}
