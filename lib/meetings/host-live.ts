// "Host is live": one optional bell to a session's paid seats, staged when the host's client
// reports its first successful call join (`POST /api/meetings/[meetingId]/host-live`).

import type { Prisma } from "@prisma/client";

import { appointmentItemHref } from "@/lib/novu/resolve-href";
import { paidParticipant } from "@/lib/booking/participants";
import {
  appointmentTypeLabel,
  planTitleOrSessionLabel,
} from "@/lib/novu/humanize";
import type { StagedTrigger } from "@/lib/novu/outbox";
import { resolveRecipientBellPolicy } from "@/lib/novu/policy";
import { stageScopedPages } from "@/lib/novu/scoped-pages";
import { NOVU_WORKFLOWS } from "@/lib/novu/workflows";
import prisma from "@/lib/prisma";
import { isOneToManyAppointmentType } from "@/lib/meetings/room-ready";
import { roomAppointmentType } from "@/lib/meetings/room-type";

export const HOST_LIVE_CLAIM_SCOPE = "meeting.host-live";
/** Longer than any session plus its rejoin grace; the auth-token sweep prunes it after. */
const CLAIM_TTL_MS = 24 * 60 * 60 * 1000;

const NAMED_PLAN = {
  select: {
    title: true,
    expertProfile: { select: { user: { select: { name: true } } } },
  },
} as const;

/** What the bell reads of a booking; an extra session's seats and plan are its class's or mentorship's. */
const RUNG_BOOKING = {
  id: true,
  organizationId: true,
  appointmentType: true,
  participants: {
    where: { ...paidParticipant(), role: "LEARNER" },
    select: { userId: true, organizationId: true },
  },
  consultation: { select: { consultationPlan: NAMED_PLAN } },
  mentorship: { select: { mentorshipPlan: NAMED_PLAN } },
  webinar: { select: { webinarPlan: NAMED_PLAN } },
  class: { select: { classPlan: NAMED_PLAN } },
  trial: { select: { mentorshipPlan: NAMED_PLAN } },
} satisfies Prisma.AppointmentSelect;

/**
 * Claims the occurrence and stages its bell pages (one attempt's worth each) in one
 * transaction, so only the first admitted host join rings and a failed stage leaves the claim open.
 */
export async function stageHostLiveBell(
  occurrenceId: string,
): Promise<StagedTrigger[]> {
  return prisma.$transaction(async (tx) => {
    const now = new Date();
    // Keyed on the occurrence alone: a rejoin, a reopened room or a second host claims nothing.
    const claim = await tx.idempotencyRecord.createMany({
      data: {
        scope: HOST_LIVE_CLAIM_SCOPE,
        key: occurrenceId,
        userId: occurrenceId,
        requestHash: occurrenceId,
        completedAt: now,
        expiresAt: new Date(now.getTime() + CLAIM_TTL_MS),
      },
      skipDuplicates: true,
    });
    if (claim.count === 0) return [];

    const occurrence = await tx.appointmentOccurrence.findUnique({
      relationLoadStrategy: "join",
      where: { id: occurrenceId },
      select: {
        endsAt: true,
        appointment: {
          select: { ...RUNG_BOOKING, extraOf: { select: RUNG_BOOKING } },
        },
      },
    });
    const own = occurrence?.appointment;
    if (!own) return [];
    const appointment = own.extraOf ?? own;
    const plan =
      appointment.consultation?.consultationPlan ??
      appointment.mentorship?.mentorshipPlan ??
      appointment.webinar?.webinarPlan ??
      appointment.class?.classPlan ??
      appointment.trial?.mentorshipPlan ??
      null;
    const workflowId = NOVU_WORKFLOWS.SESSION_HOST_LIVE;
    const { allowedRecipients } = await resolveRecipientBellPolicy(
      workflowId,
      appointment.participants.map((p) => p.userId),
      { tx },
    );
    // A group seat's own org is the attendee's scope; a 1:1 booking's org already is the payer's.
    const isGroup = isOneToManyAppointmentType(roomAppointmentType(own));
    const seatOrg = new Map(
      appointment.participants.map((p) => [p.userId, p.organizationId]),
    );
    return stageScopedPages(tx, {
      workflowId,
      recipients: allowedRecipients.map((userId) => ({
        userId,
        organizationId: isGroup
          ? (seatOrg.get(userId) ?? null)
          : appointment.organizationId,
      })),
      payload: {
        appointmentType: appointmentTypeLabel(own.appointmentType),
        planTitle: planTitleOrSessionLabel(plan?.title, own.appointmentType),
        consultantName: plan?.expertProfile?.user?.name || "Your host",
        // An extra session has no page of its own, so the bell opens its class's.
        dashboardUrl: appointmentItemHref(appointment.id),
        endsAtIso: occurrence.endsAt.toISOString(),
      },
      dedupeKey: `host-live:${occurrenceId}`,
      entityRef: `occurrence:${occurrenceId}`,
    });
  });
}
