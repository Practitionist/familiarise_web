import * as z from "zod";

import { MP4_PROBE_REASONS, type Mp4Probe } from "@/lib/storage/mp4-probe";
import { uploadRejectCopy } from "@/lib/storage/multipart-contract";

/**
 * The wire contract of `/api/consultant/intro-video`, shared by the routes and
 * the settings uploader. Client-safe.
 */

const MB = 1024 * 1024;
export const INTRO_VIDEO_MAX_BYTES = 50 * MB;
export const INTRO_VIDEO_MAX_SECONDS = 120;
export const INTRO_VIDEO_CONTENT_TYPE = "video/mp4";

export const IntroVideoUploadUrlRequestSchema = z.object({
  mimeType: z.literal(INTRO_VIDEO_CONTENT_TYPE),
  sizeBytes: z.number().int().positive().max(INTRO_VIDEO_MAX_BYTES),
});
export type IntroVideoUploadUrlRequest = z.infer<
  typeof IntroVideoUploadUrlRequestSchema
>;

export const IntroVideoUploadUrlResponseSchema = z.object({
  path: z.string().min(1),
  signedUrl: z.string().url(),
  token: z.string().min(1),
});

export const IntroVideoCommitRequestSchema = z.object({
  path: z.string().trim().min(1).max(512),
});

export const IntroVideoCommitResponseSchema = z.object({
  url: z.string().url(),
  durationSeconds: z.number().int().nonnegative(),
});
export type IntroVideoCommitResponse = z.infer<
  typeof IntroVideoCommitResponseSchema
>;

const IntroVideoErrorCode = z.enum([
  "UNAUTHORIZED",
  "NOT_FOUND",
  "INVALID_INPUT",
  "VIDEO_TYPE_UNSUPPORTED",
  "VIDEO_TOO_LARGE",
  "VIDEO_TOO_LONG",
  "VIDEO_LENGTH_UNKNOWN",
  "VIDEO_UNPLAYABLE",
  "VIDEO_NOT_UPLOADED",
  "VIDEO_PATH_INVALID",
  "VIDEO_CHANGED",
  "STORAGE_UNAVAILABLE",
  "SERVER_ERROR",
]);

export const INTRO_VIDEO_ERROR_STATUS: Record<
  z.infer<typeof IntroVideoErrorCode>,
  number
> = {
  UNAUTHORIZED: 401,
  NOT_FOUND: 404,
  INVALID_INPUT: 400,
  VIDEO_TYPE_UNSUPPORTED: 415,
  VIDEO_TOO_LARGE: 413,
  VIDEO_TOO_LONG: 422,
  VIDEO_LENGTH_UNKNOWN: 422,
  VIDEO_UNPLAYABLE: 422,
  VIDEO_NOT_UPLOADED: 404,
  VIDEO_PATH_INVALID: 400,
  VIDEO_CHANGED: 409,
  STORAGE_UNAVAILABLE: 503,
  SERVER_ERROR: 500,
};

/** The refusal body: the code, its sentence, and for an unplayable file the probe's reason. */
export const IntroVideoErrorSchema = z.object({
  code: IntroVideoErrorCode,
  error: z.string(),
  reason: z.enum(MP4_PROBE_REASONS).optional(),
  codec: z.string().optional(),
});
export type IntroVideoError = z.infer<typeof IntroVideoErrorSchema>;

/** The sentence the uploader shows, with the fix where there is one. */
export function introVideoErrorMessage(
  error: Pick<IntroVideoError, "code" | "reason" | "codec">,
): string {
  switch (error.code) {
    case "UNAUTHORIZED":
      return "Sign in again to change your intro video.";
    case "NOT_FOUND":
      return "Only an expert profile can have an intro video.";
    case "INVALID_INPUT":
      return "That request wasn't valid. Reload the page and try again.";
    case "VIDEO_TYPE_UNSUPPORTED":
      return "Upload an MP4 video. Export it as H.264 MP4.";
    case "VIDEO_TOO_LARGE":
      return `The video is larger than ${INTRO_VIDEO_MAX_BYTES / MB} MB. Export a shorter or smaller H.264 MP4.`;
    case "VIDEO_TOO_LONG":
      return `The video is longer than ${INTRO_VIDEO_MAX_SECONDS / 60} minutes. Trim it and upload it again.`;
    case "VIDEO_LENGTH_UNKNOWN":
      return "We couldn't read how long this video is. Export it again as H.264 MP4 and upload that.";
    case "VIDEO_UNPLAYABLE":
      return error.reason
        ? uploadRejectCopy(error.reason, error.codec)
        : "This file can't be played. Export it as H.264 MP4.";
    case "VIDEO_NOT_UPLOADED":
      return "The upload didn't reach storage. Try again.";
    case "VIDEO_PATH_INVALID":
      return "That upload doesn't belong to your profile. Try again.";
    case "VIDEO_CHANGED":
      return "Your intro video was changed somewhere else at the same time. Reload to see it.";
    case "STORAGE_UNAVAILABLE":
      return "Video storage is unavailable. Try again in a minute.";
    case "SERVER_ERROR":
      return "Something went wrong saving the video. Try again.";
  }
}

/** The refusal a probed file gets before or after upload; null when it may be used. */
export function judgeIntroVideo(
  probe: Mp4Probe,
  sizeBytes: number,
): Pick<IntroVideoError, "code" | "reason" | "codec"> | null {
  if (sizeBytes > INTRO_VIDEO_MAX_BYTES) return { code: "VIDEO_TOO_LARGE" };
  if (!probe.ok) {
    return {
      code: "VIDEO_UNPLAYABLE",
      reason: probe.reason,
      ...(probe.codec ? { codec: probe.codec } : {}),
    };
  }
  // The probe reads an unknown length as zero; it is refused, never passed under the limit.
  if (!(probe.durationSeconds > 0)) return { code: "VIDEO_LENGTH_UNKNOWN" };
  if (probe.durationSeconds > INTRO_VIDEO_MAX_SECONDS) {
    return { code: "VIDEO_TOO_LONG" };
  }
  return null;
}
