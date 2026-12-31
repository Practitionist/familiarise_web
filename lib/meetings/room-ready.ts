import type { AppointmentsType, PlanScreenShare } from "@prisma/client";
import { CO_PRESENTER_CALL_ROLE, HOST_CALL_ROLE } from "@/lib/stream/call-cid";
import {
  DEFAULT_SCREEN_SHARE,
  SCREEN_SHARE_TARGETS,
  TARGET_RESOLUTIONS,
  type CallResolution,
  type PlatformVideoConfig,
} from "@/lib/stream/video-quality";

export type AppointmentTypeInput = AppointmentsType | string | null | undefined;

/** Returns true for 1-to-Many events (WEBINAR, CLASS) that use moderated backstage and stage controls. */
export function isOneToManyAppointmentType(
  appointmentType: AppointmentTypeInput,
): boolean {
  return appointmentType === "WEBINAR" || appointmentType === "CLASS";
}

/** Determines whether a participant is in backstage awaiting the host's Go Live transition. */
export function isAwaitingHostGoLive(args: {
  appointmentType: AppointmentTypeInput;
  isCallLive: boolean;
  isBackstageEnabled: boolean;
}): boolean {
  if (args.isCallLive || !args.isBackstageEnabled) return false;
  return isOneToManyAppointmentType(args.appointmentType);
}

/** Disables in-call chat for free Trial sessions while keeping it enabled for paid offerings. */
export function isInCallChatAllowed(
  appointmentType: AppointmentTypeInput,
): boolean {
  return appointmentType !== "TRIAL";
}

/** Stream `limits` participant fields, as sent in `settings_override`. */
export interface CallParticipantLimits {
  max_participants: number;
  max_participants_exclude_owner?: boolean;
  max_participants_exclude_roles?: string[];
}

/** Hosts, presenters and a second device sit above the sold seats of a 1-to-Many room. */
export const GROUP_CALL_HEADROOM = 5;

/** Host, a reassigned host and one client, each on two devices: every Stream session counts. */
export const PAIR_CALL_MAX_PARTICIPANTS = 6;

/** Roles that never count toward a 1-to-Many room's cap. */
const GROUP_CAP_EXEMPT_ROLES = [
  HOST_CALL_ROLE,
  CO_PRESENTER_CALL_ROLE,
  "admin",
];

/**
 * The participant cap a call is created with: sold capacity plus headroom for a 1-to-Many
 * room (host and presenter roles excluded), a fixed small cap for a 1:1 room.
 */
export function resolveCallParticipantLimits(
  appointmentType: AppointmentTypeInput,
  capacity: number | null,
): CallParticipantLimits | undefined {
  if (!isOneToManyAppointmentType(appointmentType)) {
    return { max_participants: PAIR_CALL_MAX_PARTICIPANTS };
  }
  if (capacity === null || !Number.isInteger(capacity) || capacity < 1) {
    return undefined;
  }
  return {
    max_participants: capacity + GROUP_CALL_HEADROOM,
    max_participants_exclude_roles: GROUP_CAP_EXEMPT_ROLES,
  };
}

/** Reads the participant cap back from a Stream call so a mirror re-sends what the call already has. */
export function participantLimitsFromStream(
  limits:
    | {
        max_participants?: number;
        max_participants_exclude_owner?: boolean;
        max_participants_exclude_roles?: string[];
      }
    | null
    | undefined,
): CallParticipantLimits | undefined {
  if (typeof limits?.max_participants !== "number") return undefined;
  return {
    max_participants: limits.max_participants,
    ...(limits.max_participants_exclude_owner !== undefined
      ? {
          max_participants_exclude_owner: limits.max_participants_exclude_owner,
        }
      : {}),
    ...(limits.max_participants_exclude_roles?.length
      ? {
          max_participants_exclude_roles: limits.max_participants_exclude_roles,
        }
      : {}),
  };
}

/** Camera defaults for a 1:1 room, matching the `default` call type; Stream requires the whole video block. */
const PAIR_CALL_VIDEO = {
  enabled: true,
  camera_default_on: true,
  camera_facing: "front",
  access_request_enabled: true,
} as const;

/** A trial's camera. A trial room also has no screen sharing and no recording, whatever the plan says. */
export const TRIAL_CALL_RESOLUTION: CallResolution = "480p";

type ScreenSharePlan = { screenShare?: PlanScreenShare } | null;

/** The screen-share choice of the plan behind a booking; an extra session is passed with its parent's plan. */
export function planScreenShareOf(
  booking:
    | {
        consultation?: { consultationPlan?: ScreenSharePlan } | null;
        mentorship?: { mentorshipPlan?: ScreenSharePlan } | null;
        webinar?: { webinarPlan?: ScreenSharePlan } | null;
        class?: { classPlan?: ScreenSharePlan } | null;
      }
    | null
    | undefined,
): PlanScreenShare {
  return (
    booking?.consultation?.consultationPlan?.screenShare ??
    booking?.mentorship?.mentorshipPlan?.screenShare ??
    booking?.webinar?.webinarPlan?.screenShare ??
    booking?.class?.classPlan?.screenShare ??
    DEFAULT_SCREEN_SHARE
  );
}

/**
 * Per-call settings_override: quality, limits and 1-to-Many backstage. A block sent here replaces
 * the call type's block, so each one carries every switch it needs.
 */
export function buildCallSettingsOverride(
  appointmentType: AppointmentTypeInput,
  maxDurationSeconds: number | null,
  participantLimits: CallParticipantLimits | undefined,
  videoConfig: PlatformVideoConfig,
  screenShare: PlanScreenShare,
): Record<string, unknown> {
  const isOneToMany = isOneToManyAppointmentType(appointmentType);
  const isTrial = appointmentType === "TRIAL";
  const targetResolution =
    TARGET_RESOLUTIONS[
      isTrial ? TRIAL_CALL_RESOLUTION : videoConfig.callTargetResolution
    ];
  const sharing = isTrial ? "NONE" : screenShare;

  return {
    ...(isOneToMany
      ? {
          backstage: {
            enabled: true,
            join_ahead_time_seconds: 900,
          },
          audio: {
            mic_default_on: false,
            speaker_default_on: true,
            default_device: "speaker",
            access_request_enabled: true,
            opus_dtx_enabled: true,
            redundant_coding_enabled: true,
          },
        }
      : {}),
    video: isOneToMany
      ? {
          enabled: true,
          camera_default_on: false,
          camera_facing: "front",
          access_request_enabled: true,
          target_resolution: targetResolution,
        }
      : { ...PAIR_CALL_VIDEO, target_resolution: targetResolution },
    screensharing: {
      enabled: sharing !== "NONE",
      access_request_enabled: sharing !== "NONE",
      target_resolution:
        SCREEN_SHARE_TARGETS[
          sharing === "NONE" ? DEFAULT_SCREEN_SHARE : sharing
        ],
    },
    recording: {
      mode: isTrial ? "disabled" : "available",
      quality: videoConfig.recordingQuality,
    },
    ...(maxDurationSeconds !== null || participantLimits
      ? {
          limits: {
            ...(maxDurationSeconds !== null
              ? { max_duration_seconds: maxDurationSeconds }
              : {}),
            ...participantLimits,
          },
        }
      : {}),
  };
}
