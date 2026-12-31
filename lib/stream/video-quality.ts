import type { PlanScreenShare, VideoResolution } from "@prisma/client";
import { z } from "zod";

import { RECORDING_USD, receivedVideoUsd } from "@/lib/stream/list-prices";

/** Camera resolutions staff may choose. A shared screen follows the plan (`SCREEN_SHARE_TARGETS`), never this setting. */
export const CALL_RESOLUTIONS = ["480p", "720p", "1080p"] as const;
export const RECORDING_QUALITIES = ["720p", "1080p"] as const;

const callResolutionSchema = z.enum(CALL_RESOLUTIONS);

type ResolutionKey = (typeof CALL_RESOLUTIONS)[number];

/** The stored enum's names cannot start with a digit; the key is the database text. */
const KEY_BY_ENUM: Record<VideoResolution, ResolutionKey> = {
  P480: "480p",
  P720: "720p",
  P1080: "1080p",
};
const ENUM_BY_KEY: Record<ResolutionKey, VideoResolution> = {
  "480p": "P480",
  "720p": "P720",
  "1080p": "P1080",
};

export const videoResolutionKey = (stored: VideoResolution): ResolutionKey =>
  KEY_BY_ENUM[stored];
export const videoResolutionOf = (key: ResolutionKey): VideoResolution =>
  ENUM_BY_KEY[key];

const recordingQualitySchema = z.enum(RECORDING_QUALITIES);

export const DEFAULT_VIDEO_CONFIG = {
  callTargetResolution: "720p",
  recordingQuality: "720p",
} as const;

/** The staff edit body's fields, all optional; the door refuses an empty patch. */
export const videoConfigPatchShape = {
  callTargetResolution: callResolutionSchema.optional(),
  recordingQuality: recordingQualitySchema.optional(),
};

/** A stored value the code no longer knows reads as its default rather than failing a call. */
export const storedVideoConfigSchema = z.object({
  callTargetResolution: callResolutionSchema.catch(
    DEFAULT_VIDEO_CONFIG.callTargetResolution,
  ),
  recordingQuality: recordingQualitySchema.catch(
    DEFAULT_VIDEO_CONFIG.recordingQuality,
  ),
});

export type PlatformVideoConfig = z.infer<typeof storedVideoConfigSchema>;
export type CallResolution = z.infer<typeof callResolutionSchema>;
export type RecordingQuality = z.infer<typeof recordingQualitySchema>;

interface TargetResolution {
  width: number;
  height: number;
  bitrate: number;
}

/** Stream `target_resolution` for each key (1280x720 at 1.5 Mbps, 1920x1080 at 3 Mbps). */
export const TARGET_RESOLUTIONS: Record<CallResolution, TargetResolution> = {
  "480p": { width: 640, height: 480, bitrate: 750_000 },
  "720p": { width: 1280, height: 720, bitrate: 1_500_000 },
  "1080p": { width: 1920, height: 1080, bitrate: 3_000_000 },
};

/** What a shared screen is sent at, by the plan's choice. Stream takes at most 6 Mbps. */
export const SCREEN_SHARE_TARGETS: Record<
  Exclude<PlanScreenShare, "NONE">,
  TargetResolution
> = {
  P720: TARGET_RESOLUTIONS["720p"],
  P1080: TARGET_RESOLUTIONS["1080p"],
  P1440: { width: 2560, height: 1440, bitrate: 5_000_000 },
};

/** Used where a booking names no plan; the column's own default is the same. */
export const DEFAULT_SCREEN_SHARE = "P720" satisfies PlanScreenShare;

const cameraHint = (resolution: CallResolution) =>
  `$${receivedVideoUsd(TARGET_RESOLUTIONS[resolution]).toFixed(2)} per 1,000 minutes for each person who receives one camera this sharp.`;

/** Cost per option for the staff form, from Stream's list prices. */
export const VIDEO_COST_HINTS = {
  call: {
    "480p": cameraHint("480p"),
    "720p": cameraHint("720p"),
    "1080p": cameraHint("1080p"),
  },
  recording: {
    "720p": `HD recording is billed at $${RECORDING_USD["720p"]} per 1,000 call-minutes.`,
    "1080p": `Full HD recording is billed at $${RECORDING_USD["1080p"]} per 1,000 call-minutes.`,
  },
} as const;
