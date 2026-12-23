// Stages the booked and partially-scheduled notices, and a plan's started notice on its
// first approval, inside the allocation transaction; the caller attempts them after commit.

import { liveLearnerSeat } from "@/lib/booking/participants";
import { collaboratorUserIds } from "@/lib/collaborators/recipients";
import type { StagedSeatOpened } from "@/lib/booking/event-waitlist";
import type { Tx } from "@/lib/prisma";
import type { Prisma } from "@prisma/client";
import { EventType } from "@/utils/scheduling-engine/types";
import type { ApprovalOutcome } from "@/lib/booking/approve-request";
import {
  notifyAppointmentBooked,
  notifyAppointmentPartiallyScheduled,
} from "@/lib/novu";
import { notificationScope } from "@/lib/novu/workflows";
import { buyerBookingsHref, notificationHref } from "@/lib/novu/resolve-href";
import type { StagedNotificationBundle } from "@/lib/novu/stage-then-attempt";
import { LIVE_SLOT_WHERE } from "@/lib/booking/cancellation-scope";
import { stageSubscriptionStartedTx } from "@/lib/booking/subscription-started";

/** People waiting for a class's dates hear once its last missing session is placed. */
export async function stageDatesSet(
  tx: Tx,
  eventType: EventType,
  wrapper: { id: string } | undefined,
): Promise<StagedSeatOpened | undefined> {
  if (eventType !== "class" || !wrapper) return undefined;
  const waiting = await tx.appointmentWaitlist.findFirst({
    where: { appointmentId: wrapper.id, status: "WAITING" },
    select: { id: true },
  });
  if (!waiting) return undefined;
  // Loaded on demand: few class saves have anyone to tell.
  const { stageClassDatesSetNotices } =
    await import("@/lib/booking/event-waitlist");
  return stageClassDatesSetNotices(tx, wrapper.id, new Date());
}

/** The booked notice's recipients: the host and learners, then the plan's team, each once. */
const withTeam = (userIds: string[], team: string[]): string[] => [
  ...new Set([...userIds, ...team]),
];

/**
 * Stages the booked notice for both parties once real times exist. On a
 * webinar or class the learners are read from learner seats and the team from
 * the plan, never from staff participant rows.
 */
export async function stageAllocationNotices(
  tx: Tx,
  eventType: EventType,
  eventId: string,
  /**
   * #1206 — when only some of the plan's sessions were placed, the consultee
   * must be told how many are scheduled and what happens to the rest.
   */
  partial?: {
    partial: boolean;
    placedSessions?: number;
    requiredSessions?: number;
    unplacedSessions?: number;
  },
  outcome?: ApprovalOutcome,
  /** The rows this run wrote; each write is its own notice, never deduplicated into an earlier one. */
  placedIds: readonly (string | undefined)[] = [],
): Promise<StagedNotificationBundle> {
  // Nothing is booked before payment: an awaiting-payment approval's only
  // consultee message is the pay-link email the mint sends.
  if (outcome === "awaiting_payment") return {};
  const prisma = tx;
  // A top-up or reallocation keeps past and cancelled rows; the notice names the next live one.
  const nextLiveSession = {
    ...LIVE_SLOT_WHERE,
    isTentative: false,
    startsAt: { gte: new Date() },
  } satisfies Prisma.AppointmentOccurrenceWhereInput;
  let context: {
    userIds: string[];
    // #1206 — the partial notice goes to these only; the consultant was
    // already shown the shortfall and confirmed it.
    consulteeUserIds: string[];
    consultantName: string;
    consulteeName: string;
    planTitle: string;
    firstStart: Date | null;
    organizationId: string | null;
    appointmentId?: string;
  } | null = null;
  // A plan's first approval also tells the learner it has started.
  let started: StagedNotificationBundle = {};

  if (eventType === "consultation") {
    // join-loading: allow read inside the allocation write transaction; joining a write-path read is a separate, named decision
    const row = await prisma.consultation.findUnique({
      where: { id: eventId },
      select: {
        consultationPlan: {
          select: {
            title: true,
            expertProfile: {
              select: { user: { select: { id: true, name: true } } },
            },
          },
        },
        requestedBy: {
          select: { user: { select: { id: true, name: true } } },
        },
        appointment: {
          select: {
            id: true,
            organizationId: true,
            // A rebooked consultation keeps its voided original; the notice names the live one.
            occurrences: {
              where: nextLiveSession,
              orderBy: { startsAt: "asc" },
              take: 1,
              select: { startsAt: true },
            },
          },
        },
      },
    });
    if (!row?.appointment) return {};
    context = {
      userIds: [
        row.consultationPlan.expertProfile.user.id,
        row.requestedBy.user.id,
      ].filter(Boolean),
      consulteeUserIds: [row.requestedBy.user.id].filter(Boolean),
      consultantName:
        row.consultationPlan.expertProfile.user.name || "Consultant",
      consulteeName: row.requestedBy.user.name || "Consultee",
      planTitle: row.consultationPlan.title,
      firstStart: row.appointment.occurrences[0]?.startsAt ?? null,
      organizationId: row.appointment.organizationId,
      appointmentId: row.appointment.id,
    };
  } else if (eventType === "subscription") {
    // join-loading: allow read inside the allocation write transaction; joining a write-path read is a separate, named decision
    const row = await prisma.mentorship.findUnique({
      where: { id: eventId },
      select: {
        mentorshipPlan: {
          select: {
            title: true,
            expertProfile: {
              select: { user: { select: { id: true, name: true } } },
            },
          },
        },
        requestedBy: {
          select: { user: { select: { id: true, name: true } } },
        },
        appointment: {
          select: {
            id: true,
            organizationId: true,
            occurrences: {
              where: nextLiveSession,
              orderBy: { startsAt: "asc" },
              take: 1,
              select: { startsAt: true },
            },
          },
        },
      },
    });
    if (!row) return {};
    started = await stageSubscriptionStartedTx(tx, {
      mentorshipId: eventId,
      learnerUserId: row.requestedBy.user.id,
      learnerName: row.requestedBy.user.name,
      planTitle: row.mentorshipPlan.title,
      consultantName:
        row.mentorshipPlan.expertProfile.user.name || "Consultant",
      organizationId: row.appointment?.organizationId ?? null,
    });
    if (!row.appointment) return started;
    context = {
      userIds: [
        row.mentorshipPlan.expertProfile.user.id,
        row.requestedBy.user.id,
      ].filter(Boolean),
      consulteeUserIds: [row.requestedBy.user.id].filter(Boolean),
      consultantName:
        row.mentorshipPlan.expertProfile.user.name || "Consultant",
      consulteeName: row.requestedBy.user.name || "Consultee",
      planTitle: row.mentorshipPlan.title,
      firstStart: row.appointment.occurrences[0]?.startsAt ?? null,
      organizationId: row.appointment.organizationId,
      appointmentId: row.appointment.id,
    };
  } else if (eventType === "webinar") {
    // join-loading: allow read inside the allocation write transaction; joining a write-path read is a separate, named decision
    const row = await prisma.webinar.findUnique({
      where: { id: eventId },
      select: {
        webinarPlan: {
          select: {
            id: true,
            title: true,
            expertProfile: {
              select: { user: { select: { id: true, name: true } } },
            },
          },
        },
        appointment: {
          select: {
            id: true,
            organizationId: true,
            participants: {
              where: liveLearnerSeat(),
              select: { user: { select: { id: true, name: true } } },
            },
            occurrences: {
              where: nextLiveSession,
              select: {
                startsAt: true,
              },
            },
          },
        },
      },
    });
    if (!row?.appointment) return {};
    const plan = row.webinarPlan;
    const hostUser = plan.expertProfile?.user;
    if (!hostUser) return {};
    const userMap = new Map<string, string>();
    let firstStart: Date | null = null;
    for (const slot of row.appointment.occurrences) {
      if (!firstStart || slot.startsAt < firstStart) firstStart = slot.startsAt;
    }
    for (const { user: u } of row.appointment.participants)
      userMap.set(u.id, u.name ?? "Attendee");
    userMap.delete(hostUser.id);
    context = {
      userIds: withTeam(
        [hostUser.id, ...userMap.keys()],
        await collaboratorUserIds("webinar", plan.id, tx),
      ),
      consulteeUserIds: [...userMap.keys()],
      consultantName: hostUser.name || "Consultant",
      consulteeName:
        userMap.size === 1
          ? [...userMap.values()][0]
          : `${userMap.size} attendees`,
      planTitle: plan.title,
      firstStart,
      organizationId: row.appointment.organizationId,
      appointmentId: row.appointment.id,
    };
  } else {
    // join-loading: allow read inside the allocation write transaction; joining a write-path read is a separate, named decision
    const row = await prisma.class.findUnique({
      where: { id: eventId },
      select: {
        classPlan: {
          select: {
            id: true,
            title: true,
            expertProfile: {
              select: { user: { select: { id: true, name: true } } },
            },
          },
        },
        appointment: {
          select: {
            id: true,
            organizationId: true,
            participants: {
              where: liveLearnerSeat(),
              select: { user: { select: { id: true, name: true } } },
            },
            occurrences: {
              where: nextLiveSession,
              select: {
                startsAt: true,
              },
            },
          },
        },
      },
    });
    if (!row?.appointment) return {};
    const appts = [row.appointment];
    const plan = row.classPlan;
    const hostUser = plan.expertProfile?.user;
    if (!hostUser) return {};
    const host = hostUser;
    const userMap = new Map<string, string>();
    let firstStart: Date | null = null;
    for (const a of appts) {
      for (const slot of a.occurrences) {
        if (!firstStart || slot.startsAt < firstStart)
          firstStart = slot.startsAt;
      }
      for (const { user: u } of a.participants)
        userMap.set(u.id, u.name ?? "Attendee");
    }
    userMap.delete(host.id);
    context = {
      userIds: withTeam(
        [host.id, ...userMap.keys()],
        await collaboratorUserIds("class", plan.id, tx),
      ),
      consulteeUserIds: [...userMap.keys()],
      consultantName: host.name || "Consultant",
      consulteeName:
        userMap.size === 1
          ? [...userMap.values()][0]
          : `${userMap.size} attendees`,
      planTitle: plan.title,
      firstStart,
      organizationId: appts[0]!.organizationId,
      appointmentId: appts[0]!.id,
    };
  }

  if (!context || context.userIds.length === 0) return started;

  const payload = {
    ...notificationScope(context.organizationId),
    appointmentId: context.appointmentId,
    dateTime: context.firstStart?.toISOString(),
    appointmentType: eventType === "subscription" ? "MENTORSHIP" : eventType,
    consultantName: context.consultantName,
    consulteeName: context.consulteeName,
    planTitle: context.planTitle,
    dashboardUrl: notificationHref(context.organizationId, "appointments"),
  };

  const placedKeys = placedIds
    .filter((id): id is string => typeof id === "string")
    .sort((x, y) => (x < y ? -1 : x > y ? 1 : 0));
  const dedupeKey =
    placedKeys.length > 0
      ? `allocation:${context.appointmentId ?? eventId}:${placedKeys.join(",")}`
      : undefined;
  const results = await notifyAppointmentBooked(context.userIds, payload, {
    tx,
    dedupeKey,
  });

  // #1206 — a second, separate notice rather than a flag on the booking one:
  // the times that WERE placed are a real booking and read as one, and the
  // thing the consultee has to be told is what happened to the rest.
  if (partial?.partial && context.consulteeUserIds.length > 0) {
    results.push(
      ...(await notifyAppointmentPartiallyScheduled(
        context.consulteeUserIds,
        {
          ...payload,
          placedSessions: partial.placedSessions ?? 0,
          requiredSessions: partial.requiredSessions ?? 0,
          unplacedSessions: partial.unplacedSessions ?? 0,
        },
        { tx, dedupeKey },
      )),
    );
  }
  return {
    bells: [
      ...results.flatMap((r) => (r.staged ? [r.staged] : [])),
      ...(started.bells ?? []),
    ],
    emails: [
      ...(await firstPlacementConfirmation(tx, eventType, context, placedKeys)),
      ...(started.emails ?? []),
    ],
  };
}

/**
 * A booking paid before its time was set got no confirmation at checkout: its
 * buyer gets one when this run places its first real session.
 */
async function firstPlacementConfirmation(
  tx: Tx,
  eventType: EventType,
  context: {
    consulteeUserIds: string[];
    consulteeName: string;
    consultantName: string;
    planTitle: string;
    firstStart: Date | null;
    organizationId: string | null;
    appointmentId?: string;
  },
  placedIds: readonly string[],
): Promise<NonNullable<StagedNotificationBundle["emails"]>> {
  // A 1:1 or plan has one buyer; a webinar or class seat was confirmed at checkout.
  const oneBuyer = eventType === "consultation" || eventType === "subscription";
  const [buyer] = context.consulteeUserIds;
  const { appointmentId, firstStart } = context;
  if (!oneBuyer || !buyer || !appointmentId || !firstStart) return [];
  if (placedIds.length === 0) return [];
  const earlierRows = await tx.appointmentOccurrence.count({
    where: { appointmentId, id: { notIn: [...placedIds] } },
  });
  if (earlierRows > 0) return [];
  const confirmations = await tx.emailOutbox.count({
    where: {
      entityRef: `appointment:${appointmentId}`,
      emailType: "APPOINTMENT_BOOKED",
      deliveryUserId: buyer,
    },
  });
  if (confirmations > 0) return [];
  // Loaded on demand: only a first placement needs the email stack.
  const { stageAppointmentBookedEmail } =
    await import("@/lib/email/senders/booking");
  const rows = await stageAppointmentBookedEmail(tx, {
    appointmentId,
    consulteeUserId: buyer,
    consultantUserId: null,
    consulteeName: context.consulteeName,
    consultantName: context.consultantName,
    planTitle: context.planTitle,
    appointmentType:
      eventType === "subscription" ? "MENTORSHIP" : "CONSULTATION",
    startsAt: firstStart,
    dashboardUrl: buyerBookingsHref(context.organizationId),
  });
  return [{ rows, emailType: "APPOINTMENT_BOOKED" }];
}
