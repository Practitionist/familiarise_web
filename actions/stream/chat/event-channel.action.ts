"use server";

import * as Sentry from "@sentry/nextjs";
import prisma from "@/lib/prisma";
import {
  liveParticipant,
  NOT_COLLABORATOR_ROW,
} from "@/lib/booking/participants";
import {
  getStreamChatClient,
  withStreamCircuitBreaker,
} from "@/lib/stream-client";
import { streamLogger } from "@/lib/stream-logger";
import { upsertUserToStream } from "./user.action";
import {
  collabChannelId,
  MANAGED_CHANNEL_PREFIXES,
} from "@/lib/stream-channel-ids";
import { bookingOrgId, getDmChannelId } from "@/lib/stream-utils";
import {
  dmEligibleStatusFilter,
  excludeNonDmDirectBooking,
  OPENABLE_EVENT_STATUSES,
} from "@/lib/stream/dm-eligibility-statuses";
import { queryChannelsPaged } from "@/lib/stream/batch";
import { ConsentRequiredError } from "@/lib/compliance/dpdp";
import { isUpsertRefusal } from "@/lib/stream/connect-failure";
import {
  DEFAULT_RETENTION_DAYS,
  isPastRetention,
} from "@/lib/stream/channel-lifecycle";
import { getSession } from "@/lib/auth-server";
import { isPrivileged } from "@/lib/auth-helpers";
import { Refusal, type RefusalShape } from "@/lib/errors/refusal";
import type { PlanRef } from "@/lib/collaborators/team";
import { fenceCollaboratorGrant } from "@/lib/stream/access-revocation";
import {
  addUserToEventChannel as addUserToEventChannelInternal,
  checkEventChannelExists as checkEventChannelExistsInternal,
  eventIdSchema,
  eventTypeSchema,
  getChannelId,
  getEventData,
  isEventParticipant,
  removeUserFromEventChannel as removeUserFromEventChannelInternal,
  resolveEventRetentionDays,
  STREAM_SERVER_TRUSTED,
  userIdSchema,
  type EventType,
} from "@/lib/stream/event-channel-service";
import { PERSONA_PROFILE_SELECT, personaProfileIds } from "@/lib/auth/personas";
import { runBounded } from "@/lib/db/bounded";

type EventChannelActorCheck = { ok: true } | { ok: false; refusal: Refusal };

async function isEventChannelHost(
  userId: string,
  eventType: EventType,
  eventId: string,
): Promise<boolean> {
  try {
    const eventData = await getEventData(eventType, eventId);
    return eventData?.consultantId === userId;
  } catch (error) {
    streamLogger.warn("Could not resolve event host; denying cross-user act", {
      eventType,
      eventId,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

async function isUserEnrolledInEvent(
  userId: string,
  eventType: EventType,
  eventId: string,
): Promise<boolean> {
  if (eventType === "webinar" || eventType === "class") {
    return isEventParticipant(eventType, eventId, userId);
  }
  const eventData = await getEventData(eventType, eventId);
  if (!eventData) return false;
  return (
    eventData.consultantId === userId || eventData.members.includes(userId)
  );
}

async function requireEventChannelActor(
  forUserId: string,
  eventType: EventType,
  eventId: string,
  {
    allowEventHost = false,
    allowSelfWithoutEnrollment = false,
  }: {
    allowEventHost?: boolean;
    allowSelfWithoutEnrollment?: boolean;
  } = {},
): Promise<EventChannelActorCheck> {
  const session = await getSession();
  if (!session?.user?.id) {
    return {
      ok: false,
      refusal: new Refusal({
        code: "UNAUTHENTICATED",
        httpStatus: 401,
        userMessage: "Please sign in again to continue.",
        devMessage: "Unauthorized: sign in to manage event channel membership",
      }),
    };
  }
  if (session.user.banned) {
    throw new Error("Forbidden: account suspended");
  }
  if (
    isPrivileged(session.user.role) ||
    (allowEventHost &&
      (await isEventChannelHost(session.user.id, eventType, eventId)))
  ) {
    return { ok: true };
  }
  if (session.user.id === forUserId) {
    if (
      allowSelfWithoutEnrollment ||
      (await isUserEnrolledInEvent(session.user.id, eventType, eventId))
    ) {
      return { ok: true };
    }
    throw new Error("Forbidden: not a participant in this event");
  }
  throw new Error(
    "Forbidden: cannot manage event channel membership for another user",
  );
}

export async function checkEventChannelExists(
  eventType: EventType,
  eventId: string,
): Promise<boolean> {
  const session = await getSession();
  if (!session?.user?.id || session.user.banned) {
    return false;
  }
  return checkEventChannelExistsInternal(eventType, eventId);
}

export async function addUserToEventChannel(
  eventType: EventType,
  eventId: string,
  userId: string,
): Promise<{
  success: boolean;
  channelId: string;
  created?: boolean;
  refusal?: RefusalShape;
}> {
  eventTypeSchema.parse(eventType);
  eventIdSchema.parse(eventId);
  userIdSchema.parse(userId);

  const channelId = getChannelId(eventType, eventId);

  const actor = await requireEventChannelActor(userId, eventType, eventId);
  if (!actor.ok) {
    streamLogger.warn("Refused event channel join", {
      channelId,
      eventType,
      eventId,
      userId,
      reason: actor.refusal.devMessage,
    });
    return {
      success: false,
      channelId,
      refusal: actor.refusal.toShape(),
    };
  }

  return addUserToEventChannelInternal(eventType, eventId, userId);
}

export async function removeUserFromEventChannel(
  eventType: EventType,
  eventId: string,
  userId: string,
): Promise<{ success: boolean }> {
  eventTypeSchema.parse(eventType);
  eventIdSchema.parse(eventId);
  userIdSchema.parse(userId);

  const channelId = getChannelId(eventType, eventId);

  const actor = await requireEventChannelActor(userId, eventType, eventId, {
    allowEventHost: true,
    allowSelfWithoutEnrollment: true,
  });
  if (!actor.ok) {
    streamLogger.warn("Refused event channel removal", {
      channelId,
      eventType,
      eventId,
      userId,
      reason: actor.refusal.devMessage,
    });
    return { success: false };
  }

  return removeUserFromEventChannelInternal(eventType, eventId, userId);
}

interface DmPair {
  consultantUserId: string;
  consulteeUserId: string;
  organizationId: string | null;
}

async function ensureStreamUserUpserted(userId: string): Promise<boolean> {
  try {
    if (
      isUpsertRefusal(
        await upsertUserToStream(userId, {
          serverTrusted: STREAM_SERVER_TRUSTED,
        }),
      )
    ) {
      streamLogger.info("Skipping channel sync — Stream refused the account", {
        userId,
      });
      return false;
    }
    return true;
  } catch (err) {
    if (err instanceof ConsentRequiredError) {
      streamLogger.info("Skipping channel sync — Stream consent not granted", {
        userId,
        purposeCode: err.purposeCode,
      });
      return false;
    }
    throw err;
  }
}

async function addHostedPlanCollabChannels(
  consultantProfileId: string,
  collabChannelIds: Set<string>,
): Promise<void> {
  const [hostedWebinarPlans, hostedClassPlans] = await runBounded([
    () =>
      prisma.webinarPlan.findMany({
        where: {
          expertProfileId: consultantProfileId,
          collaborators: {
            some: {
              status: "ACCEPTED",
              expertProfile: { deletedAt: null },
            },
          },
        },
        select: { id: true },
      }),
    () =>
      prisma.classPlan.findMany({
        where: {
          expertProfileId: consultantProfileId,
          collaborators: {
            some: {
              status: "ACCEPTED",
              expertProfile: { deletedAt: null },
            },
          },
        },
        select: { id: true },
      }),
  ] as const);

  for (const plan of hostedWebinarPlans) {
    collabChannelIds.add(collabChannelId("webinar", plan.id));
  }
  for (const plan of hostedClassPlans) {
    collabChannelIds.add(collabChannelId("class", plan.id));
  }
}

function recordActiveCollabRows(
  eventType: "webinar" | "class",
  userId: string,
  tier: string,
  rows: NormalizedEventRow[],
  eventIds: { type: EventType; id: string }[],
  selfHealEvents: { type: "webinar" | "class"; id: string }[],
  collabPresenterDmPairs: DmPair[],
): void {
  for (const row of rows) {
    if (!isNormalizedEventActive(row)) continue;
    eventIds.push({ type: eventType, id: row.id });
    selfHealEvents.push({ type: eventType, id: row.id });
    if (tier === "PRESENTER") {
      collabPresenterDmPairs.push(...collectHostedRowDmPairs(userId, row));
    }
  }
}

async function collectAcceptedCollaboratorTargets(
  userId: string,
  consultantProfileId: string,
  collaboratorPlans: PlanRef[],
  collabChannelIds: Set<string>,
  eventIds: { type: EventType; id: string }[],
  selfHealEvents: { type: "webinar" | "class"; id: string }[],
  collabPresenterDmPairs: DmPair[],
): Promise<void> {
  const acceptedCollaborations = await prisma.collaborator.findMany({
    relationLoadStrategy: "join",
    where: {
      expertProfileId: consultantProfileId,
      status: "ACCEPTED",
      expertProfile: { deletedAt: null },
    },
    select: {
      tier: true,
      webinarPlanId: true,
      classPlanId: true,
      webinarPlan: {
        select: {
          ...eventPlanRetentionSelect.select,
          webinars: {
            where: { status: { in: [...OPENABLE_EVENT_STATUSES] } },
            select: {
              id: true,
              status: true,
              appointment: eventAppointmentRetentionSelect,
            },
          },
        },
      },
      classPlan: {
        select: {
          ...eventPlanRetentionSelect.select,
          classes: {
            where: { status: { in: [...OPENABLE_EVENT_STATUSES] } },
            select: {
              id: true,
              status: true,
              schedulingPeriodEndsAt: true,
              appointment: eventAppointmentRetentionSelect,
            },
          },
        },
      },
    },
  });

  for (const collab of acceptedCollaborations) {
    if (collab.webinarPlanId) {
      collaboratorPlans.push({
        planType: "webinar",
        planId: collab.webinarPlanId,
      });
      collabChannelIds.add(collabChannelId("webinar", collab.webinarPlanId));
      const rows = (collab.webinarPlan?.webinars ?? []).map((w) => ({
        id: w.id,
        status: w.status,
        plan: collab.webinarPlan,
        appointment: w.appointment,
      }));
      recordActiveCollabRows(
        "webinar",
        userId,
        collab.tier,
        rows,
        eventIds,
        selfHealEvents,
        collabPresenterDmPairs,
      );
    }
    if (collab.classPlanId) {
      collaboratorPlans.push({ planType: "class", planId: collab.classPlanId });
      collabChannelIds.add(collabChannelId("class", collab.classPlanId));
      const rows = (collab.classPlan?.classes ?? []).map((c) => ({
        id: c.id,
        status: c.status,
        fallbackEndsAt: c.schedulingPeriodEndsAt,
        plan: collab.classPlan,
        appointment: c.appointment,
      }));
      recordActiveCollabRows(
        "class",
        userId,
        collab.tier,
        rows,
        eventIds,
        selfHealEvents,
        collabPresenterDmPairs,
      );
    }
  }
}

async function removeStaleManagedChannels(
  client: ReturnType<typeof getStreamChatClient>,
  userId: string,
  expectedChannelIds: Set<string>,
): Promise<{
  staleRemovedCount: number;
  staleFailCount: number;
  degraded: boolean;
}> {
  const BATCH_SIZE = 5;
  let degraded = false;

  const { channels: streamChannels, truncated } = await queryChannelsPaged(
    (opts) =>
      withStreamCircuitBreaker(
        () =>
          client.queryChannels(
            { members: { $in: [userId] } },
            { created_at: 1 },
            opts,
          ),
        () => {
          degraded = true;
          return [];
        },
      ),
  );

  if (degraded) {
    streamLogger.warn(
      "Reconciliation degraded — Stream circuit open, no memberships examined",
      { userId, truncated },
    );
  }
  if (truncated) {
    streamLogger.warn(
      "Reconciliation truncated at Stream's offset cap; some memberships were not examined",
      { userId, examined: streamChannels.length },
    );
  }

  const staleChannels = streamChannels.filter(
    (ch) =>
      ch.id &&
      !expectedChannelIds.has(ch.id) &&
      MANAGED_CHANNEL_PREFIXES.some((prefix) => ch.id!.startsWith(prefix)),
  );

  let staleRemovedCount = 0;
  let staleFailCount = 0;

  if (staleChannels.length > 0) {
    streamLogger.info("Found stale channel memberships, cleaning up", {
      userId,
      staleCount: staleChannels.length,
      staleIds: staleChannels.map((ch) => ch.id),
    });

    for (let i = 0; i < staleChannels.length; i += BATCH_SIZE) {
      const batch = staleChannels.slice(i, i + BATCH_SIZE);
      const results = await Promise.allSettled(
        batch.map((ch) => ch.removeMembers([userId])),
      );
      for (const res of results) {
        if (res.status === "fulfilled") staleRemovedCount++;
        else staleFailCount++;
      }
    }

    streamLogger.info("Stale channel cleanup completed", {
      userId,
      staleChannelsRemoved: staleRemovedCount,
      staleFailed: staleFailCount,
    });
  }

  return { staleRemovedCount, staleFailCount, degraded };
}

/**
 * Tidies the caller's own channel list against Postgres. Not an enforcement
 * path: revocation is synchronous on the mutating action, backed by the retry
 * sweep and the daily membership reconciler.
 */
export async function syncUserEventChannels(userId: string): Promise<{
  success: boolean;
  skipped?: boolean;
  error?: string;
  refusal?: RefusalShape;
  channelsSynced?: number;
  failed?: number;
  staleChannelsRemoved?: number;
  degraded?: boolean;
  durationMs?: number;
}> {
  userIdSchema.parse(userId);

  const session = await getSession();
  if (!session?.user?.id) {
    const refusal = new Refusal({
      code: "UNAUTHENTICATED",
      httpStatus: 401,
      userMessage: "Please sign in again to continue.",
      devMessage: "Unauthorized: sign in to sync channels",
    });
    return {
      success: false,
      error: refusal.devMessage,
      refusal: refusal.toShape(),
    };
  }
  if (session.user.banned) {
    throw new Error("Forbidden: account suspended");
  }
  if (session.user.id !== userId && !isPrivileged(session.user.role)) {
    throw new Error("Forbidden: cannot sync channels for another user");
  }

  streamLogger.info("Starting channel sync for user", { userId });
  const startTime = Date.now();

  try {
    if (!(await ensureStreamUserUpserted(userId))) {
      return { success: true, skipped: true };
    }

    const client = getStreamChatClient();
    const user = await prisma.user
      .findUnique({
        where: { id: userId },
        select: PERSONA_PROFILE_SELECT,
        relationLoadStrategy: "join",
      })
      .then((row) => row && personaProfileIds(row));

    if (!user) {
      streamLogger.warn("User not found for sync", { userId });
      return { success: false, error: "User not found" };
    }

    const eventIds: { type: EventType; id: string }[] = [];
    const [webinarData, classData, directDmPairs] = await runBounded([
      () => getWebinarDataForUser(userId, user),
      () => getClassDataForUser(userId, user),
      () => getDmPairsForUser(userId, user),
    ] as const);

    webinarData.ids.forEach((id) => eventIds.push({ type: "webinar", id }));
    classData.ids.forEach((id) => eventIds.push({ type: "class", id }));

    const collabChannelIds = new Set<string>([
      ...webinarData.collabChannelIds,
      ...classData.collabChannelIds,
    ]);
    const selfHealEvents: { type: "webinar" | "class"; id: string }[] = [];
    const collabPresenterDmPairs: DmPair[] = [];
    const collaboratorPlans: PlanRef[] = [];

    if (user.expertProfileId) {
      await addHostedPlanCollabChannels(user.expertProfileId, collabChannelIds);
      await collectAcceptedCollaboratorTargets(
        userId,
        user.expertProfileId,
        collaboratorPlans,
        collabChannelIds,
        eventIds,
        selfHealEvents,
        collabPresenterDmPairs,
      );
    }

    if (selfHealEvents.length > 0) {
      await Promise.allSettled(
        selfHealEvents.map(({ type, id }) =>
          addUserToEventChannelInternal(type, id, userId),
        ),
      );
    }

    if (collabChannelIds.size > 0) {
      await Promise.allSettled(
        Array.from(collabChannelIds).map((chId) =>
          client.channel("messaging", chId).addMembers([userId]),
        ),
      );
    }

    // A collaboration that ended while these grants were in flight takes them back.
    await Promise.all(
      collaboratorPlans.map((ref) => fenceCollaboratorGrant(ref, userId)),
    );

    const mergedDmPairMap = new Map<string, DmPair>();
    for (const pair of [
      ...directDmPairs,
      ...webinarData.dmPairs,
      ...classData.dmPairs,
      ...collabPresenterDmPairs,
    ]) {
      const chId = getDmChannelId(
        pair.consultantUserId,
        pair.consulteeUserId,
        pair.organizationId,
      );
      mergedDmPairMap.set(chId, pair);
    }

    const expectedChannelIds = new Set([
      ...eventIds.map(({ type, id }) => getChannelId(type, id)),
      ...Array.from(collabChannelIds),
      ...Array.from(mergedDmPairMap.keys()),
    ]);

    const { staleRemovedCount, staleFailCount, degraded } =
      await removeStaleManagedChannels(client, userId, expectedChannelIds);

    const duration = Date.now() - startTime;
    streamLogger.info("Channel sync completed", {
      userId,
      expectedChannels: expectedChannelIds.size,
      staleChannelsRemoved: staleRemovedCount,
      staleFailed: staleFailCount,
      degraded,
      durationMs: duration,
    });

    if (degraded) {
      streamLogger.warn("Channel sync degraded — the next load retries", {
        userId,
      });
    }

    return {
      success: true,
      channelsSynced: expectedChannelIds.size,
      failed: staleFailCount,
      staleChannelsRemoved: staleRemovedCount,
      degraded,
      durationMs: duration,
    };
  } catch (error) {
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
    );
    streamLogger.error("Channel sync failed", error, { userId });
    throw error;
  }
}

async function collectConsultantDmPairs(
  userId: string,
  consultantProfileId: string,
  pairMap: Map<string, DmPair>,
): Promise<void> {
  const [consultations, subscriptions] = await runBounded([
    () =>
      prisma.consultation.findMany({
        relationLoadStrategy: "join",
        where: {
          consultationPlan: { expertProfileId: consultantProfileId },
          status: dmEligibleStatusFilter(),
          ...excludeNonDmDirectBooking(),
        },
        include: {
          requestedBy: { include: { user: { select: { id: true } } } },
          consultationPlan: { select: { organizationId: true } },
          appointment: { select: { organizationId: true } },
        },
      }),
    () =>
      prisma.mentorship.findMany({
        relationLoadStrategy: "join",
        where: {
          mentorshipPlan: { expertProfileId: consultantProfileId },
          status: dmEligibleStatusFilter(),
          ...excludeNonDmDirectBooking(),
        },
        include: {
          requestedBy: { include: { user: { select: { id: true } } } },
          mentorshipPlan: { select: { organizationId: true } },
          appointment: { select: { organizationId: true } },
        },
      }),
  ] as const);
  for (const c of [...consultations, ...subscriptions]) {
    const consulteeUserId = c.requestedBy?.user?.id;
    if (!consulteeUserId || consulteeUserId === userId) continue;
    const organizationId = bookingOrgId(c);
    const channelId = getDmChannelId(userId, consulteeUserId, organizationId);
    pairMap.set(channelId, {
      consultantUserId: userId,
      consulteeUserId,
      organizationId,
    });
  }
}

async function collectConsulteeDmPairs(
  userId: string,
  learnerProfileId: string,
  pairMap: Map<string, DmPair>,
): Promise<void> {
  const [consultations, subscriptions] = await runBounded([
    () =>
      prisma.consultation.findMany({
        relationLoadStrategy: "join",
        where: {
          requestedById: learnerProfileId,
          status: dmEligibleStatusFilter(),
          ...excludeNonDmDirectBooking(),
        },
        include: {
          consultationPlan: {
            include: {
              expertProfile: {
                include: { user: { select: { id: true } } },
              },
            },
          },
          appointment: { select: { organizationId: true } },
        },
      }),
    () =>
      prisma.mentorship.findMany({
        relationLoadStrategy: "join",
        where: {
          requestedById: learnerProfileId,
          status: dmEligibleStatusFilter(),
          ...excludeNonDmDirectBooking(),
        },
        include: {
          mentorshipPlan: {
            include: {
              expertProfile: {
                include: { user: { select: { id: true } } },
              },
            },
          },
          appointment: { select: { organizationId: true } },
        },
      }),
  ] as const);
  for (const c of consultations) {
    const consultantUserId = c.consultationPlan?.expertProfile?.user?.id;
    if (!consultantUserId || consultantUserId === userId) continue;
    const organizationId = bookingOrgId(c);
    const channelId = getDmChannelId(consultantUserId, userId, organizationId);
    pairMap.set(channelId, {
      consultantUserId,
      consulteeUserId: userId,
      organizationId,
    });
  }
  for (const s of subscriptions) {
    const consultantUserId = s.mentorshipPlan?.expertProfile?.user?.id;
    if (!consultantUserId || consultantUserId === userId) continue;
    const organizationId = bookingOrgId(s);
    const channelId = getDmChannelId(consultantUserId, userId, organizationId);
    pairMap.set(channelId, {
      consultantUserId,
      consulteeUserId: userId,
      organizationId,
    });
  }
}

async function getDmPairsForUser(
  userId: string,
  user: {
    expertProfileId: string | null;
    learnerProfileId: string | null;
  },
): Promise<DmPair[]> {
  const pairMap = new Map<string, DmPair>();

  if (user.expertProfileId) {
    await collectConsultantDmPairs(userId, user.expertProfileId, pairMap);
  }
  if (user.learnerProfileId) {
    await collectConsulteeDmPairs(userId, user.learnerProfileId, pairMap);
  }

  return Array.from(pairMap.values());
}

function isWebinarOrClassPastRetention(
  endsAt: Date | null | undefined,
  retentionDays: number | null | undefined,
): boolean {
  if (!endsAt) return false;
  return isPastRetention(endsAt, retentionDays ?? DEFAULT_RETENTION_DAYS);
}

const openableStatusSet = new Set<string>(OPENABLE_EVENT_STATUSES);

const eventPlanRetentionSelect = {
  select: {
    id: true,
    organizationId: true,
    expertProfile: { select: { user: { select: { id: true } } } },
    collaborators: {
      where: {
        status: "ACCEPTED" as const,
        expertProfile: { deletedAt: null },
      },
      select: {
        tier: true,
        expertProfile: { select: { user: { select: { id: true } } } },
      },
    },
    organization: {
      select: {
        chatRetentionDays: true,
        streamRecordingRetentionDays: true,
      },
    },
  },
};

// Read with relationLoadStrategy "join": under "query" Prisma drops the nested
// take's LIMIT and reads every occurrence.
const eventAppointmentRetentionSelect = {
  select: {
    organizationId: true,
    organization: {
      select: {
        chatRetentionDays: true,
        streamRecordingRetentionDays: true,
      },
    },
    participants: {
      where: liveParticipant(),
      select: { userId: true, role: true },
    },
    occurrences: {
      select: { endsAt: true },
      orderBy: { endsAt: "desc" as const },
      take: 1,
    },
  },
};

type EventOrgRetentionShape = {
  chatRetentionDays?: number | null;
  streamRecordingRetentionDays?: number | null;
} | null;

type EventPlanCollaboratorShape = {
  tier?: string;
  expertProfile?: { user?: { id?: string } | null } | null;
};

type EventPlanRetentionShape = {
  id?: string;
  organizationId: string | null;
  expertProfile?: { user?: { id?: string } | null } | null;
  collaborators?: EventPlanCollaboratorShape[];
  organization?: EventOrgRetentionShape;
} | null;

type EventAppointmentRetentionShape = {
  organizationId: string | null;
  organization?: EventOrgRetentionShape;
  participants?: { userId: string; role?: string }[];
  occurrences?: { endsAt: Date }[];
} | null;

type NormalizedEventRow = {
  id: string;
  status?: string;
  fallbackEndsAt?: Date | null;
  plan?: EventPlanRetentionShape;
  appointment?: EventAppointmentRetentionShape;
};

function isNormalizedEventActive(row: NormalizedEventRow): boolean {
  const endsAt =
    row.appointment?.occurrences?.[0]?.endsAt ?? row.fallbackEndsAt ?? null;
  const retention = resolveEventRetentionDays(
    row.plan?.organization,
    row.appointment?.organization,
  );
  return !isWebinarOrClassPastRetention(endsAt, retention);
}

function resolveNormalizedEventOrgId(row: NormalizedEventRow): string | null {
  return bookingOrgId({
    webinarPlan: row.plan,
    appointment: row.appointment,
  });
}

function isRowOpenableForDm(row: NormalizedEventRow): boolean {
  return !row.status || openableStatusSet.has(row.status);
}

function collectHostedRowDmPairs(
  userId: string,
  row: NormalizedEventRow,
): DmPair[] {
  if (!isRowOpenableForDm(row)) return [];
  const orgId = resolveNormalizedEventOrgId(row);
  const pairs: DmPair[] = [];
  for (const p of row.appointment?.participants ?? []) {
    if (p.role === "LEARNER" && p.userId && p.userId !== userId) {
      pairs.push({
        consultantUserId: userId,
        consulteeUserId: p.userId,
        organizationId: orgId,
      });
    }
  }
  return pairs;
}

function buildAttendedRowDmPairs(
  userId: string,
  row: NormalizedEventRow,
  requireConsulteeSeatCheck: boolean,
): DmPair[] {
  if (!isRowOpenableForDm(row)) return [];
  const hasSeat = (row.appointment?.participants ?? []).some(
    (p) => p.userId === userId && (!p.role || p.role === "LEARNER"),
  );
  if (requireConsulteeSeatCheck && !hasSeat) return [];

  const orgId = resolveNormalizedEventOrgId(row);
  const pairs: DmPair[] = [];

  const consultantUserId = row.plan?.expertProfile?.user?.id;
  if (consultantUserId && consultantUserId !== userId) {
    pairs.push({
      consultantUserId,
      consulteeUserId: userId,
      organizationId: orgId,
    });
  }

  for (const collab of row.plan?.collaborators ?? []) {
    if (collab.tier !== "PRESENTER") continue;
    const collabUserId = collab.expertProfile?.user?.id;
    if (collabUserId && collabUserId !== userId) {
      pairs.push({
        consultantUserId: collabUserId,
        consulteeUserId: userId,
        organizationId: orgId,
      });
    }
  }

  return pairs;
}

function collectNormalizedEventData(
  eventType: "webinar" | "class",
  userId: string,
  hostedRows: NormalizedEventRow[],
  collaboratorRows: NormalizedEventRow[],
  attendedRows: NormalizedEventRow[],
  requireConsulteeSeatCheck: boolean,
): { ids: string[]; collabChannelIds: string[]; dmPairs: DmPair[] } {
  const ids = new Set<string>();
  const collabChannelIds = new Set<string>();
  const dmPairs: DmPair[] = [];

  for (const row of hostedRows.filter(isNormalizedEventActive)) {
    ids.add(row.id);
    if ((row.plan?.collaborators?.length ?? 0) > 0 && row.plan?.id) {
      collabChannelIds.add(collabChannelId(eventType, row.plan.id));
    }
    dmPairs.push(...collectHostedRowDmPairs(userId, row));
  }

  for (const row of collaboratorRows.filter(isNormalizedEventActive)) {
    ids.add(row.id);
    if (row.plan?.id) {
      collabChannelIds.add(collabChannelId(eventType, row.plan.id));
    }
    const matchingCollab = (row.plan?.collaborators ?? []).find(
      (c) => c.expertProfile?.user?.id === userId,
    );
    if (matchingCollab?.tier === "PRESENTER") {
      dmPairs.push(...collectHostedRowDmPairs(userId, row));
    }
  }

  for (const row of attendedRows.filter(isNormalizedEventActive)) {
    ids.add(row.id);
    dmPairs.push(
      ...buildAttendedRowDmPairs(userId, row, requireConsulteeSeatCheck),
    );
  }

  return {
    ids: Array.from(ids),
    collabChannelIds: Array.from(collabChannelIds),
    dmPairs,
  };
}

async function getWebinarDataForUser(
  userId: string,
  user: {
    expertProfileId: string | null;
    learnerProfileId: string | null;
  },
): Promise<{ ids: string[]; collabChannelIds: string[]; dmPairs: DmPair[] }> {
  const webinarRetentionSelect = {
    id: true,
    status: true,
    webinarPlan: eventPlanRetentionSelect,
    appointment: eventAppointmentRetentionSelect,
  };

  type RawWebinarRow = {
    id: string;
    status?: string;
    webinarPlan?: EventPlanRetentionShape;
    appointment?: EventAppointmentRetentionShape;
  };

  const toNormalized = (w: RawWebinarRow): NormalizedEventRow => ({
    id: w.id,
    status: w.status,
    plan: w.webinarPlan,
    appointment: w.appointment,
  });

  const expertProfileId = user.expertProfileId;
  const [hostedWebinars, collaboratorWebinars] = expertProfileId
    ? await runBounded([
        () =>
          prisma.webinar.findMany({
            relationLoadStrategy: "join",
            where: {
              webinarPlan: { expertProfileId },
            },
            select: webinarRetentionSelect,
          }),
        () =>
          prisma.webinar.findMany({
            relationLoadStrategy: "join",
            where: {
              webinarPlan: {
                collaborators: {
                  some: {
                    expertProfileId,
                    status: "ACCEPTED",
                    expertProfile: { deletedAt: null },
                  },
                },
              },
            },
            select: webinarRetentionSelect,
          }),
      ] as const)
    : [[], []];

  const attendedWebinars = user.learnerProfileId
    ? await prisma.webinar.findMany({
        relationLoadStrategy: "join",
        where: {
          appointment: {
            participants: {
              some: { ...liveParticipant(userId), ...NOT_COLLABORATOR_ROW },
            },
          },
        },
        select: webinarRetentionSelect,
      })
    : [];

  return collectNormalizedEventData(
    "webinar",
    userId,
    (hostedWebinars ?? []).map(toNormalized),
    (collaboratorWebinars ?? []).map(toNormalized),
    (attendedWebinars ?? []).map(toNormalized),
    false,
  );
}

async function getClassDataForUser(
  userId: string,
  user: {
    expertProfileId: string | null;
    learnerProfileId: string | null;
  },
): Promise<{ ids: string[]; collabChannelIds: string[]; dmPairs: DmPair[] }> {
  const classRetentionSelect = {
    id: true,
    status: true,
    schedulingPeriodEndsAt: true,
    classPlan: eventPlanRetentionSelect,
    appointment: eventAppointmentRetentionSelect,
  };

  type RawClassRow = {
    id: string;
    status?: string;
    schedulingPeriodEndsAt?: Date | null;
    classPlan?: EventPlanRetentionShape;
    appointment?: EventAppointmentRetentionShape;
  };

  const toNormalized = (c: RawClassRow): NormalizedEventRow => ({
    id: c.id,
    status: c.status,
    fallbackEndsAt: c.schedulingPeriodEndsAt,
    plan: c.classPlan,
    appointment: c.appointment,
  });

  const expertProfileId = user.expertProfileId;
  const [hostedClasses, collaboratorClasses] = expertProfileId
    ? await runBounded([
        () =>
          prisma.class.findMany({
            relationLoadStrategy: "join",
            where: {
              classPlan: { expertProfileId },
            },
            select: classRetentionSelect,
          }),
        () =>
          prisma.class.findMany({
            relationLoadStrategy: "join",
            where: {
              classPlan: {
                collaborators: {
                  some: {
                    expertProfileId,
                    status: "ACCEPTED",
                    expertProfile: { deletedAt: null },
                  },
                },
              },
            },
            select: classRetentionSelect,
          }),
      ] as const)
    : [[], []];

  const attendedClasses = user.learnerProfileId
    ? await prisma.class.findMany({
        relationLoadStrategy: "join",
        where: {
          appointment: {
            participants: {
              some: { ...liveParticipant(userId), ...NOT_COLLABORATOR_ROW },
            },
          },
        },
        select: classRetentionSelect,
      })
    : [];

  return collectNormalizedEventData(
    "class",
    userId,
    (hostedClasses ?? []).map(toNormalized),
    (collaboratorClasses ?? []).map(toNormalized),
    (attendedClasses ?? []).map(toNormalized),
    true,
  );
}
