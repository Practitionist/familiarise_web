import { RecordingConsentDecision } from "@prisma/client";

import prisma from "@/lib/prisma";
import {
  isRecordingEnabledForAppointment,
  type AppointmentWithOwnership,
} from "@/lib/stream/recording-utils";

// A 1:1 decline blocks recording and costs the learner nothing; a webinar or class
// recording is part of the purchase, so attendees acknowledge it and cannot veto it.

/** Bump when the notice wording changes materially. Stamped on every decision. */
export const RECORDING_NOTICE_VERSION = 1;

export type ConsentRegime = "OPT_OUT" | "ACKNOWLEDGE";

export interface RecordingNotice {
  /** False when the plan has recording off — no notice, no prompt, no gate. */
  required: boolean;
  regime: ConsentRegime;
  noticeVersion: number;
  /** The caller's standing decision, if they have already made one. */
  decision: RecordingConsentDecision | null;
}

/**
 * A group session is one where the recording is part of what was bought.
 * Anything else is a 1:1 and gets the real opt-out.
 */
export function consentRegimeFor(
  appointment: AppointmentWithOwnership | null | undefined,
): ConsentRegime {
  const isGroup = Boolean(appointment?.webinar || appointment?.class);
  return isGroup ? "ACKNOWLEDGE" : "OPT_OUT";
}

/**
 * What the lobby needs to render, and what Join should gate on.
 *
 * `required: false` when the plan has recording disabled — then there is nothing
 * to disclose and nothing to block, which keeps the prompt off the overwhelming
 * majority of sessions.
 */
export async function getRecordingNotice(
  meetingId: string,
  userId: string,
  appointment: AppointmentWithOwnership | null | undefined,
): Promise<RecordingNotice> {
  const regime = consentRegimeFor(appointment);

  if (!isRecordingEnabledForAppointment(appointment)) {
    return {
      required: false,
      regime,
      noticeVersion: RECORDING_NOTICE_VERSION,
      decision: null,
    };
  }

  const existing = await prisma.recordingConsent.findUnique({
    where: { meetingId_userId: { meetingId, userId } },
    select: { decision: true },
  });

  return {
    required: true,
    regime,
    noticeVersion: RECORDING_NOTICE_VERSION,
    decision: existing?.decision ?? null,
  };
}

/**
 * Record a decision. Idempotent on (session, user) — changing your mind updates
 * the row rather than stacking a second one, and `decidedAt` moves with it so
 * the record always reflects the standing answer.
 */
export async function recordRecordingConsent(
  meetingId: string,
  userId: string,
  decision: RecordingConsentDecision,
): Promise<void> {
  const now = new Date();
  await prisma.recordingConsent.upsert({
    where: { meetingId_userId: { meetingId, userId } },
    create: {
      meetingId,
      userId,
      decision,
      decidedAt: now,
      noticeVersion: RECORDING_NOTICE_VERSION,
    },
    update: {
      decision,
      decidedAt: now,
      noticeVersion: RECORDING_NOTICE_VERSION,
    },
  });
}

export interface RecordingBlock {
  blocked: boolean;
  /** Host-facing explanation. Never names who declined. */
  reason?: string;
}

// Read before a start; a decline during a live recording is stopped by the consent route.
// The reason names nobody, and no participant's call role may record (`CALL_ROLE_GRANTS`).
export async function getRecordingBlock(
  meetingId: string,
  appointment: AppointmentWithOwnership | null | undefined,
): Promise<RecordingBlock> {
  if (consentRegimeFor(appointment) !== "OPT_OUT") return { blocked: false };

  const declined = await prisma.recordingConsent.count({
    where: { meetingId, decision: RecordingConsentDecision.DECLINED },
  });

  if (declined > 0) {
    return {
      blocked: true,
      reason:
        "Recording is unavailable for this session because a participant declined to be recorded.",
    };
  }
  return { blocked: false };
}

/** Re-exported so callers need one import for the whole consent surface. */
export { resolveAppointmentPlan } from "@/lib/stream/recording-utils";
