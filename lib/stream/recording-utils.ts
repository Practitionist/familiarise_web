/**
 * Recording Utility Functions
 * Shared helpers for recording-related operations
 */

import { atSessionPrice } from "@/lib/payments/billing/paid-by-member";
import prisma from "@/lib/prisma";
import {
  liveParticipant,
  NOT_COLLABORATOR_ROW,
  paidParticipant,
} from "@/lib/booking/participants";
import { isPresenterRole } from "@/lib/collaborators/roles";
import { seatJoinedAt } from "@/lib/booking/seat-session";
import { isFullyRefundedPurchase } from "@/lib/payments/utils/refund-balance";
import {
  holdsRecordingSeat,
  SEAT_CONFIRMED,
  slotHiddenFrom,
  slotSession,
} from "@/lib/stream/recording-seat";
import type { CollaboratorRole } from "@prisma/client";

/**
 * Type for appointment with ownership relations
 * Used for checking if an expert owns a recording/session
 */
export interface OwnedPlan {
  expertProfileId: string | null;
  recordingEnabled?: boolean;
  /** ACCEPTED rows only, when the caller selected them (#1580 C-P1-4). */
  collaborators?: { expertProfileId: string; role: CollaboratorRole }[];
}

export interface AppointmentWithOwnership {
  webinar?: { webinarPlan?: OwnedPlan | null } | null;
  class?: { classPlan?: OwnedPlan | null } | null;
  // #1134 P1-6 — 1:1 was simply absent here, which is why recording a
  // consultation or a mentorship was impossible rather than merely disabled:
  // isAppointmentOwner returned false for the actual owner, so start-recording
  // 403'd, and isRecordingEnabledForAppointment reported false regardless of
  // what the plan said.
  consultation?: { consultationPlan?: OwnedPlan | null } | null;
  mentorship?: { mentorshipPlan?: OwnedPlan | null } | null;
  trial?: {
    expertProfileId?: string | null;
    mentorshipPlan?: OwnedPlan | null;
  } | null;
}

/**
 * The plan behind an appointment, whichever of the five kinds it is.
 * One resolver so ownership and the recording flag can never disagree about
 * which plan they are reading — the bug above was exactly that divergence.
 */
export function resolveAppointmentPlan(
  appointment: AppointmentWithOwnership | null | undefined,
): OwnedPlan | null {
  if (!appointment) return null;
  return (
    appointment.webinar?.webinarPlan ??
    appointment.class?.classPlan ??
    appointment.consultation?.consultationPlan ??
    appointment.mentorship?.mentorshipPlan ??
    appointment.trial?.mentorshipPlan ??
    null
  );
}

/** The expert profiles that host a session: the plan's owner, a trial's expert and whoever the occurrence is assigned to. */
export function hostProfileIds(
  appointment: AppointmentWithOwnership | null | undefined,
  occurrenceExpertProfileId: string | null | undefined,
): string[] {
  const ids = [
    resolveAppointmentPlan(appointment)?.expertProfileId,
    appointment?.trial?.expertProfileId,
    occurrenceExpertProfileId,
  ];
  return [...new Set(ids.flatMap((id) => id ?? []))];
}

/**
 * Check if an expert may act as the appointment's host: the plan owner,
 * an occurrence-assigned enterprise org expert, or an ACCEPTED co-presenter
 * on a webinar/class plan (#1580 C-P1-4). Crew roles are members of the call
 * but never hold the recording controls.
 *
 * @param appointment - The appointment with plan relations
 * @param expertProfileId - The expert's profile ID to check against
 * @param occurrenceExpertProfileId - Optional occurrence-level assigned expert profile ID
 * @returns true if the expert owns, delivers, or co-presents the appointment
 */
export function isAppointmentOwner(
  appointment: AppointmentWithOwnership | null | undefined,
  expertProfileId: string | null | undefined,
  occurrenceExpertProfileId?: string | null,
): boolean {
  if (!expertProfileId) return false;
  if (
    occurrenceExpertProfileId &&
    occurrenceExpertProfileId === expertProfileId
  ) {
    return true;
  }
  const plan = resolveAppointmentPlan(appointment);
  if (!plan) return false;
  if (plan.expertProfileId === expertProfileId) return true;
  return (plan.collaborators ?? []).some(
    (c) => c.expertProfileId === expertProfileId && isPresenterRole(c.role),
  );
}

/** Whether the session's room can be recorded: its plan allows it. An extra session is read with its parent's plan (`withParentPlan`). */
export function isRecordingEnabledForAppointment(
  appointment: AppointmentWithOwnership | null | undefined,
): boolean {
  return resolveAppointmentPlan(appointment)?.recordingEnabled === true;
}

/**
 * Get ownership info from a recording with nested relations
 *
 * @param recording - Recording with meeting -> occurrence -> appointment relations
 * @param expertProfileId - The expert's profile ID to check against
 * @returns Object with isOwner and recordingEnabled flags
 */
export function getRecordingOwnershipInfo(
  recording: {
    meeting?: {
      occurrence?: {
        expertProfileId?: string | null;
        appointment?: AppointmentWithOwnership | null;
      } | null;
    } | null;
  } | null,
  expertProfileId: string | null | undefined,
): { isOwner: boolean; recordingEnabled: boolean } {
  const occurrence = recording?.meeting?.occurrence;
  const appointment = occurrence?.appointment;

  return {
    isOwner: isAppointmentOwner(
      appointment,
      expertProfileId,
      occurrence?.expertProfileId,
    ),
    recordingEnabled: isRecordingEnabledForAppointment(appointment),
  };
}

/**
 * Get ownership info from a meeting session with nested relations
 *
 * @param meeting - Meeting with occurrence -> appointment relations
 * @param expertProfileId - The expert's profile ID to check against
 * @returns Object with isOwner and recordingEnabled flags
 */
/**
 * Appointment shape for title generation (includes plan titles for all event types)
 */
interface AppointmentWithTitles {
  webinar?: { webinarPlan?: { title?: string } | null } | null;
  class?: { classPlan?: { title?: string } | null } | null;
  consultation?: { consultationPlan?: { title?: string } | null } | null;
  mentorship?: { mentorshipPlan?: { title?: string } | null } | null;
  trial?: { mentorshipPlan?: { title?: string } | null } | null;
  /** Set on an extra session, whose plan above is its parent's. */
  extraOf?: unknown;
}

/**
 * Generate a recording title from appointment info and date.
 * Shared across recording handlers and sync functions to avoid duplication.
 */
export function generateRecordingTitle(
  appointment: AppointmentWithTitles | null | undefined,
  recordedAt: Date,
): string {
  let title = "Recording";

  if (appointment?.webinar?.webinarPlan?.title) {
    title = `Webinar: ${appointment.webinar.webinarPlan.title}`;
  } else if (appointment?.class?.classPlan?.title) {
    title = `Class: ${appointment.class.classPlan.title}`;
  } else if (appointment?.consultation?.consultationPlan?.title) {
    title = `Consultation: ${appointment.consultation.consultationPlan.title}`;
  } else if (appointment?.mentorship?.mentorshipPlan?.title) {
    title = `Mentorship: ${appointment.mentorship.mentorshipPlan.title}`;
  } else if (appointment?.trial?.mentorshipPlan?.title) {
    title = `Trial: ${appointment.trial.mentorshipPlan.title}`;
  }

  if (appointment?.extraOf) title += " (extra session)";

  const dateStr = recordedAt.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
  });

  return `${title} - ${dateStr}`;
}

/**
 * The session that dates slot `ordinal`, when the class hides past sessions from late joiners; else null.
 * An extra is dated by its own session: it shares its number with one the class sold.
 */
async function sessionHiddenFromLateJoiners(
  classId: string,
  ordinal: number,
  extraId: string | null,
) {
  const run = await prisma.class.findUnique({
    relationLoadStrategy: "join",
    where: { id: classId },
    select: {
      classPlan: { select: { lateJoinersGetPastRecordings: true } },
      appointment: {
        select: {
          occurrences: {
            where: { ordinal, deletedAt: null },
            orderBy: { startsAt: "asc" },
            select: { startsAt: true, completionStatus: true },
          },
        },
      },
    },
  });
  if (!run || run.classPlan.lateJoinersGetPastRecordings) return null;
  const sessions = extraId
    ? await prisma.appointmentOccurrence.findMany({
        where: { appointmentId: extraId, ordinal, deletedAt: null },
        orderBy: { startsAt: "asc" },
        select: { startsAt: true, completionStatus: true },
      })
    : (run.appointment?.occurrences ?? []);
  return slotSession(sessions) ?? null;
}

/**
 * The live seat holders of the meeting's booking who may play its recordings: the two sides of a 1:1,
 * or a run's hosts and the learners playback admits by seat, payment and refund. With the recorded session's
 * `ordinal`, a class that hides past sessions from late joiners leaves out the seats its slot is hidden from.
 * An extra session's seats are those of the class or mentorship it follows.
 */
export async function getEventAttendeeIds(
  appointment:
    | {
        id: string;
        webinar?: { id: string } | null;
        class?: { id: string } | null;
        extraOf?: { id: string } | null;
      }
    | null
    | undefined,
  ordinal?: number,
): Promise<string[]> {
  if (!appointment) return [];

  const scope = appointment.webinar
    ? { appointment: { webinarId: appointment.webinar.id } }
    : appointment.class
      ? { appointment: { classId: appointment.class.id } }
      : { appointmentId: appointment.extraOf?.id ?? appointment.id };

  const seats = await prisma.appointmentParticipant.findMany({
    where: { ...scope, ...liveParticipant(), ...NOT_COLLABORATOR_ROW },
    select: {
      id: true,
      userId: true,
      appointmentId: true,
      role: true,
      status: true,
      paymentId: true,
      createdAt: true,
      holdStartedAt: true,
      payment: { select: { createdAt: true } },
    },
  });
  if (seats.length === 0) return [];

  const userIds = Array.from(new Set(seats.map((seat) => seat.userId)));
  const orders = await prisma.payment.findMany({
    where: {
      ...scope,
      userId: { in: userIds },
      paymentStatus: "SUCCEEDED",
      deletedAt: null,
    },
    select: {
      id: true,
      description: true,
      userId: true,
      appointmentId: true,
      amountPaise: true,
      paymentIntent: true,
      refunds: { select: { amountPaise: true, status: true, metadata: true } },
    },
  });
  const payments = await atSessionPrice(prisma, orders);
  const isGroup = Boolean(appointment.webinar ?? appointment.class);
  const admitted = new Set(
    isGroup
      ? (
          await prisma.appointmentParticipant.findMany({
            where: { ...scope, ...paidParticipant(), role: "LEARNER" },
            select: { id: true },
          })
        ).map((seat) => seat.id)
      : [],
  );
  // Only a seat the room does not admit is judged by its history.
  const unadmitted = isGroup
    ? seats.filter((s) => s.role === "LEARNER" && !admitted.has(s.id))
    : [];
  const confirmedBefore = new Set(
    unadmitted.length > 0
      ? (
          await prisma.bookingStatusHistory.findMany({
            where: {
              ...SEAT_CONFIRMED,
              entityId: { in: unadmitted.map((seat) => seat.id) },
            },
            select: { entityId: true },
          })
        ).map((row) => row.entityId)
      : [],
  );
  const slot =
    appointment.class && ordinal !== undefined
      ? await sessionHiddenFromLateJoiners(
          appointment.class.id,
          ordinal,
          appointment.extraOf ? appointment.id : null,
        )
      : null;
  const entitled = seats.filter((seat) => {
    const own = payments.filter(
      (p) => p.userId === seat.userId && p.appointmentId === seat.appointmentId,
    );
    if (isFullyRefundedPurchase(own)) return false;
    if (!isGroup || seat.role !== "LEARNER") return true;
    return (
      holdsRecordingSeat(
        {
          ...seat,
          admitted: admitted.has(seat.id),
          wasConfirmed: confirmedBefore.has(seat.id),
        },
        own,
      ) &&
      (slot === null || !slotHiddenFrom(slot, seatJoinedAt(seat, seat.payment)))
    );
  });
  return Array.from(new Set(entitled.map((seat) => seat.userId)));
}

export function getMeetingOwnershipInfo(
  meeting: {
    occurrence?: {
      expertProfileId?: string | null;
      appointment?: AppointmentWithOwnership | null;
    } | null;
  } | null,
  expertProfileId: string | null | undefined,
): { isOwner: boolean; recordingEnabled: boolean } {
  const occurrence = meeting?.occurrence;
  const appointment = occurrence?.appointment;

  return {
    isOwner: isAppointmentOwner(
      appointment,
      expertProfileId,
      occurrence?.expertProfileId,
    ),
    recordingEnabled: isRecordingEnabledForAppointment(appointment),
  };
}

/** A file that has not arrived this long after its session ended is overdue: the slots stop waiting and the reconciler looks for it. */
export const RECORDING_OVERDUE_MS = 2 * 60 * 60 * 1000;

const STREAM_COPY_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;

/** Stream deletes its copy 14 days after the recording ends; webhook and sync share this. */
export function streamCopyExpiresAt(endTime: Date | string): Date {
  const endMs = new Date(endTime).getTime();
  return new Date(
    (Number.isFinite(endMs) ? endMs : Date.now()) + STREAM_COPY_RETENTION_MS,
  );
}
