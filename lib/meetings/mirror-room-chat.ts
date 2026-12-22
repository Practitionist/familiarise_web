import { liveParticipant } from "@/lib/booking/participants";
import prisma, { type Tx } from "@/lib/prisma";
import { CLASS_PREFIX, WEBINAR_PREFIX } from "@/lib/stream-channel-ids";
import { getStreamChatClient, isStreamConfigured } from "@/lib/stream-client";
import { streamLogger } from "@/lib/stream-logger";
import { bookingOrgId, getDmChannelId } from "@/lib/stream-utils";
import type { StageQuestion } from "@/lib/meetings/stage-qa";

export interface CanonicalMeetingChannel {
  channelType: "messaging" | "team";
  channelId: string;
  consultantUserId?: string;
  consulteeUserId?: string;
  organizationId?: string | null;
}

type AppointmentForMirroring = {
  id?: string;
  appointmentType?: string | null;
  /** The organisation that funded a booking on a personal plan. */
  organizationId?: string | null;
  consultation?: {
    consultationPlan?: {
      organizationId?: string | null;
      expertProfile?: { userId?: string | null } | null;
    } | null;
  } | null;
  mentorship?: {
    mentorshipPlan?: {
      organizationId?: string | null;
      expertProfile?: { userId?: string | null } | null;
    } | null;
  } | null;
  webinar?: { id?: string | null } | null;
  class?: { id?: string | null } | null;
  trial?: unknown;
};

const planScope = (
  plan: { organizationId?: string | null } | null | undefined,
) => (plan ? { organizationId: plan.organizationId ?? null } : null);

function resolveAppointmentKind(
  appointment: AppointmentForMirroring,
): string | null {
  if (appointment.appointmentType) return appointment.appointmentType;
  if (appointment.webinar?.id) return "WEBINAR";
  if (appointment.class?.id) return "CLASS";
  return null;
}

/**
 * Resolves the canonical Stream Chat channel for a session:
 * - 1:1 Consultations & Subscriptions -> persistent DM (`dm-*` / `dmo-*`)
 * - Webinars & Classes -> cohort channel (`webinar-*` / `class-*`)
 * - Trials -> null (chat disabled)
 */
export async function resolveCanonicalMeetingChannel(
  appointment: AppointmentForMirroring | null | undefined,
  db: Pick<Tx, "appointmentParticipant"> = prisma,
): Promise<CanonicalMeetingChannel | null> {
  if (!appointment) return null;

  const type = resolveAppointmentKind(appointment);
  if (!type || type === "TRIAL") return null;

  if (appointment.webinar?.id) {
    return {
      channelType: "team",
      channelId: `${WEBINAR_PREFIX}${appointment.webinar.id}`,
    };
  }

  if (appointment.class?.id) {
    return {
      channelType: "team",
      channelId: `${CLASS_PREFIX}${appointment.class.id}`,
    };
  }

  const consultantUserId =
    appointment.consultation?.consultationPlan?.expertProfile?.userId ??
    appointment.mentorship?.mentorshipPlan?.expertProfile?.userId ??
    null;
  // The ledger's own scope rule: the plan's organisation, else the one that funded the booking.
  const organizationId = bookingOrgId({
    consultationPlan: planScope(appointment.consultation?.consultationPlan),
    mentorshipPlan: planScope(appointment.mentorship?.mentorshipPlan),
    appointment: { organizationId: appointment.organizationId ?? null },
  });

  if (!consultantUserId || !appointment.id) return null;

  const consulteeSeat = await db.appointmentParticipant.findFirst({
    where: {
      appointmentId: appointment.id,
      userId: { not: consultantUserId },
      ...liveParticipant(),
    },
    select: { userId: true },
  });

  if (!consulteeSeat?.userId) return null;

  return {
    channelType: "messaging",
    channelId: getDmChannelId(
      consultantUserId,
      consulteeSeat.userId,
      organizationId,
    ),
    consultantUserId,
    consulteeUserId: consulteeSeat.userId,
    organizationId,
  };
}

/**
 * The channel the mirror may post into: one the chat reconciler created and left open.
 * Stream answers 201 to a send into a read-only channel and stores nothing.
 */
async function openMirrorTarget(
  appointment: AppointmentForMirroring | null | undefined,
): Promise<CanonicalMeetingChannel | null> {
  const target = await resolveCanonicalMeetingChannel(appointment);
  if (!target) return null;
  const row = await prisma.chatChannel.findUnique({
    where: { streamChannelId: target.channelId },
    select: { frozenAt: true, purgedAt: true },
  });
  return row && !row.frozenAt && !row.purgedAt ? target : null;
}

/**
 * Mirrors an in-room chat message into the session's canonical Stream Chat channel
 * so pre-call, live in-room, and post-call messages share one history.
 */
export async function mirrorChatMessageToStreamChannel(args: {
  appointment: AppointmentForMirroring | null | undefined;
  senderUserId: string;
  text: string;
  callId: string;
  roomMessageId: string;
}): Promise<string | null> {
  if (!isStreamConfigured()) return null;

  try {
    const target = await openMirrorTarget(args.appointment);
    if (!target) return null;
    const chat = getStreamChatClient();
    const res = await chat
      .channel(target.channelType, target.channelId)
      .sendMessage({
        id: args.roomMessageId,
        text: args.text,
        user_id: args.senderUserId,
      });

    return res.message?.id ?? null;
  } catch (error) {
    streamLogger.debug("Best-effort Stream Chat room mirror skipped", {
      callId: args.callId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/**
 * Mirrors an answered Q&A question into the canonical Stream Chat channel
 * when the host posts a written answer so attendees keep the Q&A record post-session.
 */
export async function mirrorAnsweredQuestionToStreamChannel(args: {
  appointment: AppointmentForMirroring | null | undefined;
  hostUserId: string;
  callId: string;
  question: StageQuestion;
}): Promise<void> {
  if (!isStreamConfigured() || !args.question.answerText) return;

  try {
    const target = await openMirrorTarget(args.appointment);
    if (!target) return;

    const formatted = `Q (${args.question.authorName}): ${args.question.text}\nA: ${args.question.answerText}`;
    await getStreamChatClient()
      .channel(target.channelType, target.channelId)
      .sendMessage({
        id: `qa-${args.question.id}`,
        text: formatted,
        user_id: args.hostUserId,
      });
  } catch (error) {
    streamLogger.debug("Best-effort Q&A answer mirror skipped", {
      callId: args.callId,
      questionId: args.question.id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
