import type { PlanScreenShare, Prisma } from "@prisma/client";

import { withParentPlan } from "@/lib/booking/extra-sessions";
import { MAX_CALL_DURATION_MS } from "@/lib/meetings/duration-cap";
import {
  isOneToManyAppointmentType,
  planScreenShareOf,
  TRIAL_CALL_RESOLUTION,
} from "@/lib/meetings/room-ready";
import { roomAppointmentType } from "@/lib/meetings/room-type";
import prisma from "@/lib/prisma";
import { PAIR_INCOMING_VIDEO } from "@/lib/stream/incoming-video";
import { RECORDING_USD, receivedVideoUsd } from "@/lib/stream/list-prices";
import { getPlatformVideoConfig } from "@/lib/stream/video-config";
import {
  SCREEN_SHARE_TARGETS,
  TARGET_RESOLUTIONS,
  type CallResolution,
} from "@/lib/stream/video-quality";

/** Maximum billable minutes attributed to a single device presence interval (4 hours). */
export const MAX_INTERVAL_MINUTES = 240;

export interface StreamUsageEstimate {
  from: Date;
  to: Date;
  totalIntervals: number;
  oneOnOneParticipantMinutes: number;
  groupParticipantMinutes: number;
  totalParticipantMinutes: number;
  recordingCallMinutes: number;
  recordingCostUsd: number;
  /** Everybody receives one camera all the time, plus the recordings. */
  lowCostUsd: number;
  /** The same with a screen shared throughout at the plan's resolution. */
  highCostUsd: number;
}

export interface EstimateStreamUsageOptions {
  from: Date;
  to: Date;
  now?: Date;
}

const plan = { select: { screenShare: true } } as const;

/** What an extra session takes from the class or mentorship it follows. */
const soldPlans = {
  appointmentType: true,
  mentorship: { select: { mentorshipPlan: plan } },
  class: { select: { classPlan: plan } },
} satisfies Prisma.AppointmentSelect;

const presenceSelect = {
  joinedAt: true,
  leftAt: true,
  meeting: { select: { endedAt: true } },
  occurrence: {
    select: {
      endsAt: true,
      appointment: {
        select: {
          ...soldPlans,
          consultation: { select: { consultationPlan: plan } },
          webinar: { select: { webinarPlan: plan } },
          extraOf: { select: soldPlans },
        },
      },
    },
  },
} satisfies Prisma.MeetingPresenceSelect;

const round = (value: number, places: number) =>
  Math.round(value * 10 ** places) / 10 ** places;

/** One camera, and that camera with a shared screen; a trial or a NONE plan shares no screen. */
function minuteRates(
  roomType: string | null,
  screenShare: PlanScreenShare,
  groupCamera: CallResolution,
): { low: number; high: number } {
  const isTrial = roomType === "TRIAL";
  let camera: CallResolution = PAIR_INCOMING_VIDEO;
  if (isTrial) camera = TRIAL_CALL_RESOLUTION;
  else if (isOneToManyAppointmentType(roomType)) camera = groupCamera;
  const low = receivedVideoUsd(TARGET_RESOLUTIONS[camera]);
  if (isTrial || screenShare === "NONE") return { low, high: low };
  return {
    low,
    high: receivedVideoUsd(
      TARGET_RESOLUTIONS[camera],
      SCREEN_SHARE_TARGETS[screenShare],
    ),
  };
}

/**
 * Estimates Stream Video minutes and a low to high USD cost over `[from, to]` at list prices, from the stored
 * `MeetingPresence` intervals (Stream's settled record, so a session counts once its attendance has settled) and the
 * recordings Stream made. Today's quality settings price the whole window. No invoice has been compared with it.
 *
 * A row with no `leftAt` falls back to `meeting.endedAt`, then
 * `occurrence.endsAt`, then `now`, capped at `MAX_INTERVAL_MINUTES`.
 */
export async function estimateStreamVideoUsage(
  options: EstimateStreamUsageOptions,
): Promise<StreamUsageEstimate> {
  const { from, to, now = new Date() } = options;
  const config = await getPlatformVideoConfig();

  const rows = await prisma.meetingPresence.findMany({
    relationLoadStrategy: "join",
    where: {
      // No call outlasts the cap, so nobody who joined earlier can still have been there at `from`.
      joinedAt: {
        gte: new Date(from.getTime() - MAX_CALL_DURATION_MS),
        lte: to,
      },
    },
    select: presenceSelect,
  });
  const recorded = await prisma.recording.aggregate({
    where: { origin: "STREAM", recordedAt: { gte: from, lte: to } },
    _sum: { durationInMinutes: true },
  });

  let oneOnOneParticipantMinutes = 0;
  let groupParticipantMinutes = 0;
  let totalIntervals = 0;
  let lowVideoUsd = 0;
  let highVideoUsd = 0;

  for (const row of rows) {
    const effectiveLeftAt =
      row.leftAt ?? row.meeting?.endedAt ?? row.occurrence?.endsAt ?? now;
    const intervalStart = row.joinedAt > from ? row.joinedAt : from;
    const intervalEnd = effectiveLeftAt < to ? effectiveLeftAt : to;
    if (intervalEnd <= intervalStart) {
      continue;
    }
    totalIntervals += 1;
    const durationMinutes = Math.min(
      MAX_INTERVAL_MINUTES,
      (intervalEnd.getTime() - intervalStart.getTime()) / 60_000,
    );

    const { appointment } = row.occurrence;
    const roomType = roomAppointmentType(appointment);
    if (isOneToManyAppointmentType(roomType)) {
      groupParticipantMinutes += durationMinutes;
    } else {
      oneOnOneParticipantMinutes += durationMinutes;
    }
    const rates = minuteRates(
      roomType,
      planScreenShareOf(withParentPlan(appointment)),
      config.callTargetResolution,
    );
    lowVideoUsd += (durationMinutes / 1000) * rates.low;
    highVideoUsd += (durationMinutes / 1000) * rates.high;
  }

  const recordingCallMinutes = recorded._sum.durationInMinutes ?? 0;
  const recordingCostUsd =
    (recordingCallMinutes / 1000) * RECORDING_USD[config.recordingQuality];

  return {
    from,
    to,
    totalIntervals,
    oneOnOneParticipantMinutes: round(oneOnOneParticipantMinutes, 2),
    groupParticipantMinutes: round(groupParticipantMinutes, 2),
    totalParticipantMinutes: round(
      oneOnOneParticipantMinutes + groupParticipantMinutes,
      2,
    ),
    recordingCallMinutes,
    recordingCostUsd: round(recordingCostUsd, 4),
    lowCostUsd: round(lowVideoUsd + recordingCostUsd, 4),
    highCostUsd: round(highVideoUsd + recordingCostUsd, 4),
  };
}
