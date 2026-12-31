import type { Call, SfuModels } from "@stream-io/video-react-sdk";

/**
 * The video quality a person chooses to receive. Stream bills each person by the pixels they receive, so this decides
 * the cost as well as the picture. `auto` sets no preference: the SDK asks for each camera at the size of its tile. A
 * fixed choice replaces that size for every camera, small tiles too, and never touches a shared screen.
 */
export const incomingVideoSettings = [
  "auto",
  "1080p",
  "720p",
  "480p",
  "off",
] as const;

export type IncomingVideoSetting = (typeof incomingVideoSettings)[number];

/** What a one-to-one room starts at: one large tile, so a fixed size saves more than fitting it. */
export const PAIR_INCOMING_VIDEO = "480p" satisfies IncomingVideoSetting;

/** What a person receives until they choose: a webinar or class fits each camera to its tile. */
export const defaultIncomingVideo = (isGroup: boolean): IncomingVideoSetting =>
  isGroup ? "auto" : PAIR_INCOMING_VIDEO;

const RESOLUTIONS: Record<
  Exclude<IncomingVideoSetting, "auto" | "off">,
  SfuModels.VideoDimension
> = {
  "1080p": { width: 1920, height: 1080 },
  "720p": { width: 1280, height: 720 },
  "480p": { width: 640, height: 480 },
};

/** Labels are in the viewer's terms, not the encoder's. */
export const incomingVideoLabels: Record<
  IncomingVideoSetting,
  { label: string; hint: string }
> = {
  auto: { label: "Auto", hint: "Fits each picture on your screen" },
  "1080p": { label: "Full HD", hint: "Sharpest — uses the most data" },
  "720p": { label: "HD", hint: "Good detail, moderate data" },
  "480p": { label: "SD", hint: "Steadier on a weak connection" },
  off: { label: "Audio only", hint: "Uses the least data" },
};

export function incomingVideoSettingToResolution(
  setting: IncomingVideoSetting,
): SfuModels.VideoDimension | undefined {
  if (setting === "auto" || setting === "off") return undefined;
  return RESOLUTIONS[setting];
}

/**
 * Applies the choice to the call.
 *
 * `auto` and `off` are the two ends of `setIncomingVideoEnabled` — enabling
 * also drops any resolution preference, which is what makes it the way back
 * from a manual cap as well as from audio-only.
 *
 * Order matters for the capped settings: enabling clears the overrides, so the
 * resolution has to be set AFTER it or it is wiped by the same call that was
 * meant to make room for it.
 */
export function applyIncomingVideoSetting(
  call: Call,
  setting: IncomingVideoSetting,
): void {
  if (setting === "off") {
    call.setIncomingVideoEnabled(false);
    return;
  }

  call.setIncomingVideoEnabled(true);

  if (setting !== "auto") {
    call.setPreferredIncomingVideoResolution(
      incomingVideoSettingToResolution(setting),
    );
  }
}

/**
 * Reads `useIncomingVideoSettings()` back into the choice that produced it, so
 * the menu shows what is actually in force rather than a local mirror that can
 * drift from the call.
 */
export function resolveIncomingVideoSetting(state: {
  enabled: boolean;
  preferredResolution?: SfuModels.VideoDimension;
}): IncomingVideoSetting {
  if (!state.enabled) return "off";
  const height = state.preferredResolution?.height;
  if (!height) return "auto";
  if (height >= 1080) return "1080p";
  if (height >= 720) return "720p";
  return "480p";
}
