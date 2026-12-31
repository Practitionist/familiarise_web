import { withParentPlan } from "@/lib/booking/extra-sessions";
import * as Sentry from "@sentry/nextjs";
import { z } from "zod";
import type { AppointmentsType, Prisma } from "@prisma/client";
import prisma from "@/lib/prisma";
import { isDeadOccurrence } from "@/lib/appointments/occurrences";
import {
  resolvePlanOwnerIds,
  resolvePrimaryPlanOwnerIds,
} from "@/lib/booking/plan-owners";
import { liveParticipant } from "@/lib/booking/participants";
import { mayHostSession } from "@/lib/enterprise/membership-guards";
import { isPresenterRole } from "@/lib/collaborators/roles";
import { teamPlanOf } from "@/lib/collaborators/team";
import { getSession } from "@/lib/auth-server";
import { isPrivileged } from "@/lib/auth-helpers";
import { upsertUsersToStream } from "@/actions/stream/chat/user.action";
import { streamLogger } from "@/lib/stream-logger";
import { SYSTEM_VIDEO_USER_ID } from "@/lib/stream/system-users";
import { callRoleFor, collaboratorCallRole } from "@/lib/meetings/call-roles";
import { HOST_CALL_ROLE } from "@/lib/stream/call-cid";
import type { RoomGrant } from "@/lib/stream/access-revocation";
import { bookingOrgId } from "@/lib/stream-utils";
import {
  resolveRoomCapSeconds,
  roomTimeCustom,
} from "@/lib/meetings/duration-cap";
import {
  buildCallSettingsOverride,
  planScreenShareOf,
  resolveCallParticipantLimits,
} from "@/lib/meetings/room-ready";
import { effectiveMaxParticipants } from "@/lib/events/capacity";
import { getPlatformVideoConfig } from "@/lib/stream/video-config";
import { roomAppointmentType } from "@/lib/meetings/room-type";

/** Callers here are already entitled via readSlotForCaller, so syncing the session's other members is allowed. */
const STREAM_SERVER_TRUSTED = Symbol.for("familiarise.stream.serverTrusted");

export const slotIdSchema = z.string().min(1, "Slot ID is required");

const ownerProfileSelect = {
  select: {
    id: true,
    userId: true,
    user: { select: { id: true, name: true } },
  },
} as const;

const occurrenceSelect = {
  id: true,
  startsAt: true,
  endsAt: true,
  isTentative: true,
  appointmentId: true,
  completionStatus: true,
  expertProfileId: true,
} as const;

const collaboratorsSelect = {
  where: {
    status: "ACCEPTED" as const,
    expertProfile: { deletedAt: null },
  },
  select: { role: true, expertProfile: ownerProfileSelect },
} as const;

/** The plan of the two kinds of booking that may have extra sessions. */
const soldPlanSelect = {
  mentorship: {
    select: {
      mentorshipPlan: {
        select: {
          screenShare: true,
          title: true,
          organizationId: true,
          expertProfile: ownerProfileSelect,
        },
      },
    },
  },
  class: {
    select: {
      maxParticipants: true,
      classPlan: {
        select: {
          screenShare: true,
          id: true,
          maxParticipants: true,
          title: true,
          organizationId: true,
          expertProfile: ownerProfileSelect,
          collaborators: collaboratorsSelect,
        },
      },
    },
  },
} satisfies Prisma.AppointmentSelect;

/** The caller's own seat; an expert enters on the plan, never on their own row in a 1:1. */
const learnerSeat = (userId: string) =>
  ({
    where: { ...liveParticipant(userId), role: "LEARNER" },
    select: { id: true },
    take: 1,
  }) satisfies Prisma.Appointment$participantsArgs;

const appointmentAccessSelect = (userId: string) =>
  ({
    appointmentType: true,
    organizationId: true,
    participants: learnerSeat(userId),
    consultation: {
      select: {
        consultationPlan: {
          select: {
            screenShare: true,
            title: true,
            organizationId: true,
            expertProfile: ownerProfileSelect,
          },
        },
      },
    },
    webinar: {
      select: {
        maxParticipants: true,
        webinarPlan: {
          select: {
            screenShare: true,
            id: true,
            maxParticipants: true,
            title: true,
            organizationId: true,
            expertProfile: ownerProfileSelect,
            collaborators: collaboratorsSelect,
          },
        },
      },
    },
    ...soldPlanSelect,
    // An extra session is entered by the seat on its class or mentorship.
    extraOf: {
      select: {
        id: true,
        appointmentType: true,
        participants: learnerSeat(userId),
        ...soldPlanSelect,
      },
    },
    trial: {
      select: {
        mentorshipPlan: {
          select: {
            title: true,
            organizationId: true,
            expertProfile: ownerProfileSelect,
          },
        },
      },
    },
  }) satisfies Prisma.AppointmentSelect;

/** The plan behind a booking, as `mayHostSession` reads it. */
function hostedPlanOf(
  appointment: Prisma.AppointmentGetPayload<{
    select: ReturnType<typeof appointmentAccessSelect>;
  }>,
) {
  const plan =
    appointment.consultation?.consultationPlan ??
    appointment.mentorship?.mentorshipPlan ??
    appointment.webinar?.webinarPlan ??
    appointment.class?.classPlan ??
    appointment.trial?.mentorshipPlan;
  return plan
    ? {
        organizationId: plan.organizationId,
        expertProfileId: plan.expertProfile?.id ?? null,
      }
    : null;
}

/** Loads an occurrence and its appointment only when the caller is entitled to the session. */
export async function readSlotForCaller(slotId: string) {
  const session = await getSession();
  const userId = session?.user?.id;
  if (!userId || session.user.banned === true) return null;

  const row = await prisma.appointmentOccurrence.findUnique({
    relationLoadStrategy: "join",
    where: { id: slotId },
    select: {
      ...occurrenceSelect,
      appointment: { select: appointmentAccessSelect(userId) },
    },
  });
  if (!row?.appointment) return null;

  const { appointment: own, ...slot } = row;
  const appointment = own.extraOf
    ? { ...withParentPlan(own), participants: own.extraOf.participants }
    : own;
  const expertProfileId = session.user.expertProfileId;
  const entitled =
    appointment.participants.length > 0 ||
    (!!expertProfileId &&
      (slot.expertProfileId === expertProfileId ||
        resolvePlanOwnerIds(appointment).includes(expertProfileId)) &&
      (await mayHostSession(
        prisma,
        hostedPlanOf(appointment),
        expertProfileId,
      ))) ||
    isPrivileged(session.user.role);

  if (!entitled) {
    streamLogger.warn("Rejected meeting resolution for unrelated caller", {
      slotId,
      userId,
    });
    return null;
  }

  return { slot, appointment, userId, expertProfileId };
}

type SessionCallMember = { user_id: string; role: string };

type SessionCallProfile = {
  startsAt: Date;
  endsAt: Date;
  durationMinutes: number;
  offeringTitle: string | null;
  members: SessionCallMember[];
  hostUserIds: string[];
  hostControlUserIds: string[];
  guestUserIds: string[];
  hostName: string | null;
  guestName: string | null;
};

type AuthorizedSlotRead = NonNullable<
  Awaited<ReturnType<typeof readSlotForCaller>>
>;
type AuthorizedAppointment = AuthorizedSlotRead["appointment"];
type ProfileEntry = {
  id: string;
  userId?: string | null;
  user?: { id?: string | null; name?: string | null } | null;
};

function rememberProfile(
  profile: ProfileEntry | null | undefined,
  profileToUser: Map<string, string>,
  userToName: Map<string, string>,
): void {
  if (!profile) return;
  const resolvedUserId = profile.userId ?? profile.user?.id ?? null;
  if (!resolvedUserId) return;
  profileToUser.set(profile.id, resolvedUserId);
  if (profile.user?.name) {
    userToName.set(resolvedUserId, profile.user.name);
  }
}

function collectAppointmentProfiles(
  appointment: AuthorizedAppointment,
  profileToUser: Map<string, string>,
  userToName: Map<string, string>,
): void {
  const planProfiles = [
    appointment.consultation?.consultationPlan?.expertProfile,
    appointment.mentorship?.mentorshipPlan?.expertProfile,
    appointment.webinar?.webinarPlan?.expertProfile,
    appointment.class?.classPlan?.expertProfile,
    appointment.trial?.mentorshipPlan?.expertProfile,
  ];
  for (const profile of planProfiles) {
    rememberProfile(profile, profileToUser, userToName);
  }
  const collaborators = [
    ...(appointment.webinar?.webinarPlan?.collaborators ?? []),
    ...(appointment.class?.classPlan?.collaborators ?? []),
  ];
  for (const collaborator of collaborators) {
    rememberProfile(collaborator.expertProfile, profileToUser, userToName);
  }
}

async function ensureOccurrenceProfileMapped(args: {
  occurrenceProfileId: string | null;
  callerExpertProfileId: string | null | undefined;
  callerUserId: string;
  profileToUser: Map<string, string>;
  userToName: Map<string, string>;
}): Promise<void> {
  const { occurrenceProfileId, profileToUser, userToName } = args;
  if (!occurrenceProfileId || profileToUser.has(occurrenceProfileId)) return;
  if (args.callerExpertProfileId === occurrenceProfileId) {
    profileToUser.set(occurrenceProfileId, args.callerUserId);
    return;
  }
  const occProfile = await prisma.expertProfile.findUnique({
    where: { id: occurrenceProfileId },
    ...ownerProfileSelect,
  });
  rememberProfile(occProfile, profileToUser, userToName);
}

function resolveOwnerProfileId(
  appointment: AuthorizedAppointment,
): string | null {
  return (
    appointment.consultation?.consultationPlan?.expertProfile?.id ??
    appointment.mentorship?.mentorshipPlan?.expertProfile?.id ??
    appointment.webinar?.webinarPlan?.expertProfile?.id ??
    appointment.class?.classPlan?.expertProfile?.id ??
    appointment.trial?.mentorshipPlan?.expertProfile?.id ??
    null
  );
}

function resolveHostIdentitySets(
  occurrenceProfileId: string | null,
  appointment: AuthorizedAppointment,
  profileToUser: Map<string, string>,
): { hostUserIds: string[]; hostControlUserIds: string[] } {
  const hostProfileIds = [
    ...(occurrenceProfileId ? [occurrenceProfileId] : []),
    ...resolvePlanOwnerIds(appointment),
  ];
  const occurrenceAssignedUserId = occurrenceProfileId
    ? (profileToUser.get(occurrenceProfileId) ?? null)
    : null;
  const hostUserIds = [
    ...new Set([
      ...(occurrenceAssignedUserId ? [occurrenceAssignedUserId] : []),
      ...hostProfileIds
        .map((profileId) => profileToUser.get(profileId))
        .filter((userId): userId is string => Boolean(userId)),
    ]),
  ];
  const presenterProfileIds = [
    ...(appointment.webinar?.webinarPlan?.collaborators ?? []),
    ...(appointment.class?.classPlan?.collaborators ?? []),
  ]
    .filter((collaborator) => isPresenterRole(collaborator.role))
    .map((collaborator) => collaborator.expertProfile?.id);
  const ownerProfileId = resolveOwnerProfileId(appointment);
  const hostControlUserIds = [
    ...new Set([
      ...(occurrenceAssignedUserId ? [occurrenceAssignedUserId] : []),
      ...[occurrenceProfileId, ownerProfileId, ...presenterProfileIds]
        .map((profileId) => (profileId ? profileToUser.get(profileId) : null))
        .filter((userId): userId is string => Boolean(userId)),
    ]),
  ];
  return { hostUserIds, hostControlUserIds };
}

/** Each host-side person's call role, by user id: the occurrence's host and the plan owner, then the accepted team. */
function teamCallRoles(
  occurrenceProfileId: string | null,
  appointment: AuthorizedAppointment,
  isGroupEvent: boolean,
  profileToUser: Map<string, string>,
): Map<string, string> {
  const roles = new Map<string, string>();
  const collaborators = [
    ...(appointment.webinar?.webinarPlan?.collaborators ?? []),
    ...(appointment.class?.classPlan?.collaborators ?? []),
  ];
  for (const { role, expertProfile } of collaborators) {
    const userId = profileToUser.get(expertProfile.id);
    if (userId) roles.set(userId, collaboratorCallRole(role));
  }
  for (const profileId of [
    occurrenceProfileId,
    ...resolvePrimaryPlanOwnerIds(appointment),
  ]) {
    const userId = profileId ? profileToUser.get(profileId) : undefined;
    if (userId) roles.set(userId, callRoleFor({ role: "host" }, isGroupEvent));
  }
  return roles;
}

async function resolveGuestUserIds(
  appointmentId: string,
  isGroupEvent: boolean,
  hostUserIds: string[],
  userToName: Map<string, string>,
): Promise<string[]> {
  if (isGroupEvent) return [];
  const hosts = new Set(hostUserIds);
  const attendees = await prisma.appointmentParticipant.findMany({
    where: { appointmentId, ...liveParticipant(), role: "LEARNER" },
    select: { user: { select: { id: true, name: true } } },
  });
  for (const { user: attendee } of attendees) {
    if (attendee.name) userToName.set(attendee.id, attendee.name);
  }
  return [...new Set(attendees.map(({ user }) => user.id))].filter(
    (userId) => !hosts.has(userId),
  );
}

function resolveOfferingTitle(
  appointment: AuthorizedAppointment,
): string | null {
  return (
    appointment.consultation?.consultationPlan?.title ??
    appointment.mentorship?.mentorshipPlan?.title ??
    appointment.webinar?.webinarPlan?.title ??
    appointment.class?.classPlan?.title ??
    appointment.trial?.mentorshipPlan?.title ??
    null
  );
}

/** Resolves session bounds, offering title, and Stream call members for an occurrence. */
async function resolveSessionCallProfile(
  anchorSlotId: string,
): Promise<SessionCallProfile | null> {
  const validatedSlotId = slotIdSchema.parse(anchorSlotId);

  try {
    const authorized = await readSlotForCaller(validatedSlotId);
    if (!authorized) return null;
    const {
      slot: anchor,
      appointment,
      userId: callerUserId,
      expertProfileId: callerExpertProfileId,
    } = authorized;
    if (!anchor.appointmentId || isDeadOccurrence(anchor)) return null;

    const isGroupEvent = !!(appointment.webinar ?? appointment.class);
    const profileToUser = new Map<string, string>();
    const userToName = new Map<string, string>();
    collectAppointmentProfiles(appointment, profileToUser, userToName);
    await ensureOccurrenceProfileMapped({
      occurrenceProfileId: anchor.expertProfileId,
      callerExpertProfileId,
      callerUserId,
      profileToUser,
      userToName,
    });

    // Someone the plan's organisation no longer lets host is named nowhere on the call.
    const plan = hostedPlanOf(appointment);
    for (const profileId of [...profileToUser.keys()]) {
      if (!(await mayHostSession(prisma, plan, profileId))) {
        profileToUser.delete(profileId);
      }
    }

    const { hostUserIds, hostControlUserIds } = resolveHostIdentitySets(
      anchor.expertProfileId,
      appointment,
      profileToUser,
    );
    const guestUserIds = await resolveGuestUserIds(
      appointment.extraOf?.id ?? anchor.appointmentId,
      isGroupEvent,
      hostUserIds,
      userToName,
    );

    const teamRoles = teamCallRoles(
      anchor.expertProfileId,
      appointment,
      isGroupEvent,
      profileToUser,
    );
    const guestRole = callRoleFor({ role: "participant" }, isGroupEvent);
    const candidateUserIds = [...hostUserIds, ...guestUserIds];
    let droppedIds = new Set<string>();
    try {
      const upsertResult = await upsertUsersToStream(candidateUserIds, {
        serverTrusted: STREAM_SERVER_TRUSTED,
      });
      droppedIds = new Set(upsertResult?.droppedIds ?? []);
    } catch (upsertError) {
      streamLogger.warn(
        "Best-effort member upsert failed while resolving session call profile",
        {
          slotId: validatedSlotId,
          error:
            upsertError instanceof Error
              ? upsertError.message
              : String(upsertError),
        },
      );
    }

    return {
      startsAt: anchor.startsAt,
      endsAt: anchor.endsAt,
      durationMinutes: Math.round(
        (anchor.endsAt.getTime() - anchor.startsAt.getTime()) / 60_000,
      ),
      offeringTitle: resolveOfferingTitle(appointment),
      members: candidateUserIds
        .filter((user_id) => !droppedIds.has(user_id))
        .map((user_id) => ({
          user_id,
          role: teamRoles.get(user_id) ?? guestRole,
        })),
      hostUserIds,
      hostControlUserIds,
      guestUserIds,
      hostName: userToName.get(hostUserIds[0] ?? "") ?? null,
      guestName: userToName.get(guestUserIds[0] ?? "") ?? null,
    };
  } catch (error) {
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "stream" } },
    );
    streamLogger.error("Failed to resolve session call profile", error, {
      slotId: validatedSlotId,
    });
    return null;
  }
}

export function resolveAppointmentOrgId(
  appointment: {
    organizationId?: string | null;
    consultation?: {
      consultationPlan?: { organizationId?: string | null } | null;
    } | null;
    mentorship?: {
      mentorshipPlan?: { organizationId?: string | null } | null;
    } | null;
    webinar?: {
      webinarPlan?: { organizationId?: string | null } | null;
    } | null;
    class?: {
      classPlan?: { organizationId?: string | null } | null;
    } | null;
    trial?: {
      mentorshipPlan?: { organizationId?: string | null } | null;
    } | null;
  } | null,
): string | null {
  if (!appointment) return null;
  return bookingOrgId({
    consultationPlan: appointment.consultation?.consultationPlan
      ? {
          organizationId:
            appointment.consultation.consultationPlan.organizationId ?? null,
        }
      : null,
    mentorshipPlan:
      appointment.mentorship?.mentorshipPlan ||
      appointment.trial?.mentorshipPlan
        ? {
            organizationId:
              appointment.mentorship?.mentorshipPlan?.organizationId ??
              appointment.trial?.mentorshipPlan?.organizationId ??
              null,
          }
        : null,
    webinarPlan: appointment.webinar?.webinarPlan
      ? {
          organizationId:
            appointment.webinar.webinarPlan.organizationId ?? null,
        }
      : null,
    classPlan: appointment.class?.classPlan
      ? {
          organizationId: appointment.class.classPlan.organizationId ?? null,
        }
      : null,
    appointment: { organizationId: appointment.organizationId ?? null },
  });
}

interface CallDescription {
  title: string;
  description: string;
}

function describeCall(
  appointmentType: AppointmentsType,
  appointmentId: string | null | undefined,
  profile: SessionCallProfile | null,
): CallDescription {
  const offeringTitle = profile?.offeringTitle ?? null;
  const guestName = profile?.guestName ?? null;

  if (guestName) {
    return {
      title: `${appointmentType} with ${guestName}`,
      description: `${appointmentType} Meeting`,
    };
  }
  if (appointmentType === "WEBINAR" && offeringTitle) {
    return {
      title: `Webinar: ${offeringTitle}`,
      description: `Webinar Session for ${offeringTitle}`,
    };
  }
  if (appointmentType === "CLASS" && offeringTitle) {
    return {
      title: `Class: ${offeringTitle}`,
      description: `Class Session for ${offeringTitle}`,
    };
  }
  return {
    title: `Meeting for Appointment ${appointmentId ?? "unknown"}`,
    description: `${appointmentType} Meeting`,
  };
}

/** The extension a room carries; Postgres `Meeting` owns it and every call payload is derived from it. */
export interface RoomExtension {
  extendedSeconds: number;
  extensionsUsed: number;
}

function buildCallCustom(args: {
  occurrenceId: string;
  appointmentId: string | null | undefined;
  appointmentType: AppointmentsType;
  roomType: string | null;
  organizationId: string | null;
  profile: SessionCallProfile | null;
  extension: RoomExtension;
}): Record<string, unknown> {
  const { profile } = args;
  const { title, description } = describeCall(
    args.appointmentType,
    args.appointmentId,
    profile,
  );

  const expertUserId = profile?.hostUserIds[0] ?? null;
  const learnerUserId = profile?.guestUserIds[0] ?? null;
  const hostUserIds = profile?.hostControlUserIds ?? [];

  return {
    title,
    description,
    appointmentId: args.appointmentId ?? null,
    slotId: args.occurrenceId,
    occurrenceId: args.occurrenceId,
    appointmentType: args.appointmentType,
    // Stated only when the room is shaped by another booking: the meeting page follows it.
    ...(args.roomType !== args.appointmentType
      ? { roomType: args.roomType }
      : {}),
    ...(args.organizationId
      ? {
          organizationId: args.organizationId,
          organization_id: args.organizationId,
        }
      : {}),
    ...(expertUserId ? { consultantUserId: expertUserId } : {}),
    ...(hostUserIds.length > 0 ? { hostUserIds } : {}),
    ...(learnerUserId ? { learnerUserId } : {}),
    ...(profile
      ? {
          sessionStartsAt: profile.startsAt.toISOString(),
          ...roomTimeCustom({
            bookedEndsAt: profile.endsAt,
            ...args.extension,
          }),
          sessionDurationMinutes: profile.durationMinutes,
          ...(profile.offeringTitle
            ? { offeringTitle: profile.offeringTitle }
            : {}),
          ...(profile.hostName ? { hostName: profile.hostName } : {}),
          ...(profile.guestName ? { guestName: profile.guestName } : {}),
        }
      : {}),
  };
}

type AuthorizedSlot = NonNullable<
  Awaited<ReturnType<typeof readSlotForCaller>>
>;

/** Seats sold for a webinar or class instance; null for a 1:1 session. */
function resolveEventCapacity(
  appointment: AuthorizedAppointment,
): number | null {
  const { webinar, class: classEvent } = appointment;
  if (webinar) return effectiveMaxParticipants(webinar, webinar.webinarPlan);
  if (classEvent) {
    return effectiveMaxParticipants(classEvent, classEvent.classPlan);
  }
  return null;
}

/**
 * The one getOrCreate payload a room is created with, whether provisioned or reopened.
 * It names people as they stand now, so the caller re-checks them with `fenceRoomGrant` once the room is saved.
 */
export async function buildRoomCallPlan(
  authorized: AuthorizedSlot,
  extension: RoomExtension,
) {
  const occurrenceId = authorized.slot.id;
  const [profile, videoConfig] = await Promise.all([
    resolveSessionCallProfile(occurrenceId),
    getPlatformVideoConfig(),
  ]);
  const startsAt = profile?.startsAt ?? authorized.slot.startsAt;
  if (!profile?.hostUserIds.length) {
    streamLogger.warn("Minting a call without a resolvable host", {
      slotId: occurrenceId,
    });
  }

  const { appointmentType } = authorized.appointment;
  const roomType = roomAppointmentType(authorized.appointment);
  const settingsOverride = buildCallSettingsOverride(
    roomType,
    profile
      ? resolveRoomCapSeconds(
          startsAt,
          profile.endsAt,
          extension.extendedSeconds,
        )
      : null,
    resolveCallParticipantLimits(
      roomType,
      resolveEventCapacity(authorized.appointment),
    ),
    videoConfig,
    planScreenShareOf(authorized.appointment),
  );
  const payload = {
    data: {
      created_by_id: SYSTEM_VIDEO_USER_ID,
      starts_at: startsAt,
      settings_override: settingsOverride,
      custom: buildCallCustom({
        occurrenceId,
        appointmentId: authorized.slot.appointmentId,
        appointmentType,
        roomType,
        organizationId: resolveAppointmentOrgId(authorized.appointment),
        profile,
        extension,
      }),
      ...(profile && profile.members.length > 0
        ? { members: profile.members }
        : {}),
    },
  };
  return payload;
}

/** The people a create names, with the booking and plan their places are re-checked against. A person listed twice counts under the first role. */
export function roomGrantOf(
  { slot, appointment }: AuthorizedSlot,
  members: readonly { user_id: string; role?: string }[],
): RoomGrant {
  const roles = new Map<string, string | undefined>();
  for (const { user_id, role } of members) {
    if (!roles.has(user_id)) roles.set(user_id, role);
  }
  const userIds = [...roles.keys()];
  return {
    appointmentId: appointment.extraOf?.id ?? slot.appointmentId,
    plan: teamPlanOf(appointment),
    userIds,
    // An organisation cannot take out an expert who still hosts its sessions, so a `host` place needs no re-check.
    teamUserIds: userIds.filter((id) => roles.get(id) !== HOST_CALL_ROLE),
  };
}
