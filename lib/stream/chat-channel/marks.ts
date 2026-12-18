import type { ChatChannelKind, ChatDirtyScope, Prisma } from "@prisma/client";
import prisma from "@/lib/prisma";
import { newId } from "@/lib/ids/new-id";
import { bookingOrgId, getDmChannelId } from "@/lib/stream-utils";
import {
  CLASS_PREFIX,
  collabChannelId,
  WEBINAR_PREFIX,
} from "@/lib/stream-channel-ids";
import { DM_ELIGIBLE_STATUSES } from "@/lib/stream/dm-eligibility-statuses";

/** A row the fold creates when it is missing, keyed by its Stream channel id. */
export interface ChatChannelSeed {
  kind: ChatChannelKind;
  streamChannelId: string;
  webinarId?: string;
  classId?: string;
  webinarPlanId?: string;
  classPlanId?: string;
  userLowId?: string;
  userHighId?: string;
  organizationId?: string | null;
}

interface Resolution {
  creates: ChatChannelSeed[];
  dirty: string[];
}

export function directSeed(
  userA: string,
  userB: string,
  organizationId: string | null,
): ChatChannelSeed {
  const [low, high] = userA < userB ? [userA, userB] : [userB, userA];
  return {
    kind: "DIRECT",
    streamChannelId: getDmChannelId(low, high, organizationId),
    userLowId: low,
    userHighId: high,
    organizationId,
  };
}

export function eventSeed(
  type: "webinar" | "class",
  eventId: string,
  organizationId: string | null,
): ChatChannelSeed {
  return type === "webinar"
    ? {
        kind: "EVENT",
        streamChannelId: `${WEBINAR_PREFIX}${eventId}`,
        webinarId: eventId,
        organizationId,
      }
    : {
        kind: "EVENT",
        streamChannelId: `${CLASS_PREFIX}${eventId}`,
        classId: eventId,
        organizationId,
      };
}

export function planTeamSeed(
  planType: "webinar" | "class",
  planId: string,
  organizationId: string | null,
): ChatChannelSeed {
  return {
    kind: "PLAN_TEAM",
    streamChannelId: collabChannelId(planType, planId),
    ...(planType === "webinar"
      ? { webinarPlanId: planId }
      : { classPlanId: planId }),
    organizationId,
  };
}

const eventPlanSelect = {
  select: {
    organizationId: true,
    expertProfile: { select: { userId: true } },
    collaborators: {
      where: {
        status: "ACCEPTED",
        tier: "PRESENTER",
        expertProfile: { deletedAt: null },
      },
      select: { expertProfile: { select: { userId: true } } },
    },
  },
} satisfies Prisma.WebinarPlanDefaultArgs;

const directPlanSelect = {
  select: {
    organizationId: true,
    expertProfile: { select: { userId: true } },
  },
} satisfies Prisma.ConsultationPlanDefaultArgs;

function loadMarkedAppointment(appointmentId: string) {
  return prisma.appointment.findUnique({
    where: { id: appointmentId },
    relationLoadStrategy: "join",
    select: {
      appointmentType: true,
      organizationId: true,
      deletedAt: true,
      participants: {
        select: {
          userId: true,
          role: true,
          status: true,
          organizationId: true,
        },
      },
      consultation: {
        select: {
          status: true,
          requestedBy: { select: { userId: true } },
          consultationPlan: directPlanSelect,
        },
      },
      mentorship: {
        select: {
          status: true,
          requestedBy: { select: { userId: true } },
          mentorshipPlan: directPlanSelect,
        },
      },
      webinar: {
        select: { id: true, status: true, webinarPlan: eventPlanSelect },
      },
      class: { select: { id: true, status: true, classPlan: eventPlanSelect } },
    },
  });
}

type MarkedAppointment = NonNullable<
  Awaited<ReturnType<typeof loadMarkedAppointment>>
>;

function resolveDirectBooking(
  appt: MarkedAppointment,
  narrowTo: string | null,
): Resolution {
  const booking = appt.consultation ?? appt.mentorship;
  const plan =
    appt.consultation?.consultationPlan ?? appt.mentorship?.mentorshipPlan;
  const expert = plan?.expertProfile?.userId;
  const learner = booking?.requestedBy?.userId;
  if (!booking || !expert || !learner || expert === learner) {
    return { creates: [], dirty: [] };
  }
  if (narrowTo && narrowTo !== expert && narrowTo !== learner) {
    return { creates: [], dirty: [] };
  }
  const seed = directSeed(
    expert,
    learner,
    bookingOrgId({ consultationPlan: plan, appointment: appt }),
  );
  const eligible =
    DM_ELIGIBLE_STATUSES.includes(booking.status) &&
    appt.appointmentType !== "TRIAL" &&
    !appt.participants.some(
      (p) => p.role === "LEARNER" && p.status === "REFUNDED",
    );
  return {
    creates: eligible && !appt.deletedAt ? [seed] : [],
    dirty: [seed.streamChannelId],
  };
}

async function resolveEventBooking(
  appointmentId: string,
  appt: MarkedAppointment,
  narrowTo: string | null,
): Promise<Resolution> {
  const event = appt.webinar
    ? {
        type: "webinar" as const,
        ...appt.webinar,
        plan: appt.webinar.webinarPlan,
      }
    : appt.class
      ? { type: "class" as const, ...appt.class, plan: appt.class.classPlan }
      : null;
  if (!event) return { creates: [], dirty: [] };
  const organizationId = bookingOrgId({
    webinarPlan: event.plan,
    appointment: appt,
  });
  const room = eventSeed(event.type, event.id, organizationId);
  const creates: ChatChannelSeed[] =
    event.status === "DRAFT" || appt.deletedAt ? [] : [room];
  const dirty = [room.streamChannelId];

  const host = event.plan.expertProfile?.userId ?? null;
  const presenters = new Set(
    [
      host,
      ...event.plan.collaborators.map((c) => c.expertProfile.userId),
    ].filter((id): id is string => Boolean(id)),
  );
  // A seat an organisation paid for has that organisation's DM when the plan has none.
  const dmScopeOf = (seat: { organizationId: string | null }) =>
    bookingOrgId({ webinarPlan: event.plan, seat, appointment: appt });
  const people = appt.participants.filter(
    (p) => !narrowTo || p.userId === narrowTo,
  );
  for (const presenter of presenters) {
    for (const person of people) {
      if (person.userId === presenter) continue;
      dirty.push(
        directSeed(presenter, person.userId, dmScopeOf(person)).streamChannelId,
      );
    }
  }
  const openable = event.status === "SCHEDULED" || event.status === "COMPLETED";
  if (host && openable && !appt.deletedAt) {
    // Lazy: the booking transitions reach this module, and the seat rules reach them.
    const { paidParticipant } = await import("@/lib/booking/participants");
    const paid = await prisma.appointmentParticipant.findMany({
      where: {
        appointmentId,
        role: "LEARNER",
        ...paidParticipant(),
        ...(narrowTo ? { userId: narrowTo } : {}),
      },
      select: { userId: true, organizationId: true },
    });
    for (const seat of paid) {
      if (seat.userId !== host) {
        creates.push(directSeed(host, seat.userId, dmScopeOf(seat)));
      }
    }
  }
  return { creates, dirty };
}

async function resolveAppointment(
  appointmentId: string,
  narrowTo: string | null,
): Promise<Resolution> {
  const appt = await loadMarkedAppointment(appointmentId);
  if (!appt) return { creates: [], dirty: [] };
  if (appt.consultation || appt.mentorship) {
    return resolveDirectBooking(appt, narrowTo);
  }
  return resolveEventBooking(appointmentId, appt, narrowTo);
}

async function streamIdsWhere(
  where: Prisma.ChatChannelWhereInput,
): Promise<string[]> {
  const rows = await prisma.chatChannel.findMany({
    where,
    select: { streamChannelId: true },
  });
  return rows.map((r) => r.streamChannelId);
}

const ofUser = (userId: string) => ({
  OR: [{ userLowId: userId }, { userHighId: userId }],
});

async function resolvePlan(
  planType: "webinar" | "class",
  planId: string,
  narrowTo: string | null,
): Promise<Resolution> {
  const select = {
    organizationId: true,
    _count: {
      select: { collaborators: { where: { status: "ACCEPTED" as const } } },
    },
  };
  const plan =
    planType === "webinar"
      ? await prisma.webinarPlan.findUnique({
          where: { id: planId },
          relationLoadStrategy: "join",
          select: { ...select, webinars: { select: { id: true } } },
        })
      : await prisma.classPlan.findUnique({
          where: { id: planId },
          relationLoadStrategy: "join",
          select: { ...select, classes: { select: { id: true } } },
        });
  if (!plan) return { creates: [], dirty: [] };
  const team = planTeamSeed(planType, planId, plan.organizationId);
  const eventIds =
    "webinars" in plan
      ? plan.webinars.map((w) => `${WEBINAR_PREFIX}${w.id}`)
      : plan.classes.map((c) => `${CLASS_PREFIX}${c.id}`);
  const dms = narrowTo
    ? await streamIdsWhere({ kind: "DIRECT", ...ofUser(narrowTo) })
    : [];
  return {
    creates: plan._count.collaborators > 0 ? [team] : [],
    dirty: [team.streamChannelId, ...eventIds, ...dms],
  };
}

function eventRowsOfUser(userId: string): Prisma.ChatChannelWhereInput {
  const staffOf = {
    OR: [
      { expertProfile: { userId } },
      { collaborators: { some: { expertProfile: { userId } } } },
    ],
  };
  const seatOf = { appointment: { participants: { some: { userId } } } };
  return {
    kind: "EVENT",
    OR: [
      { webinar: { OR: [seatOf, { webinarPlan: staffOf }] } },
      { class: { OR: [seatOf, { classPlan: staffOf }] } },
    ],
  };
}

async function resolveOrganization(
  organizationId: string,
  narrowTo: string | null,
): Promise<Resolution> {
  if (!narrowTo) {
    return { creates: [], dirty: await streamIdsWhere({ organizationId }) };
  }
  const seatOf = {
    appointment: { participants: { some: { userId: narrowTo } } },
  };
  // A seat this organisation paid for sits in another scope's event chat and DM.
  const sponsoredSeatOf = {
    appointment: {
      participants: { some: { userId: narrowTo, organizationId } },
    },
  };
  return {
    creates: [],
    dirty: await streamIdsWhere({
      OR: [
        {
          organizationId,
          OR: [
            { kind: "EVENT", OR: [{ webinar: seatOf }, { class: seatOf }] },
            { kind: "PLAN_TEAM" },
          ],
        },
        { kind: "DIRECT", ...ofUser(narrowTo) },
        {
          kind: "EVENT",
          OR: [{ webinar: sponsoredSeatOf }, { class: sponsoredSeatOf }],
        },
      ],
    }),
  };
}

async function resolveUser(userId: string): Promise<Resolution> {
  const staffOf = {
    OR: [
      { expertProfile: { userId } },
      { collaborators: { some: { expertProfile: { userId } } } },
      { organization: { orgMemberships: { some: { userId } } } },
    ],
  };
  return {
    creates: [],
    dirty: await streamIdsWhere({
      OR: [
        { kind: "DIRECT", ...ofUser(userId) },
        eventRowsOfUser(userId),
        {
          kind: "PLAN_TEAM",
          OR: [{ webinarPlan: staffOf }, { classPlan: staffOf }],
        },
      ],
    }),
  };
}

/** The channels one group of marks names, and the rows to create for them. */
export async function resolveChatScope(
  scope: ChatDirtyScope,
  scopeId: string,
  userId: string | null,
): Promise<Resolution> {
  switch (scope) {
    case "APPOINTMENT":
      return resolveAppointment(scopeId, userId);
    case "WEBINAR_PLAN":
      return resolvePlan("webinar", scopeId, userId);
    case "CLASS_PLAN":
      return resolvePlan("class", scopeId, userId);
    case "ORGANIZATION":
      return resolveOrganization(scopeId, userId);
    case "USER":
      return resolveUser(scopeId);
    case "CHANNEL":
      return { creates: [], dirty: await streamIdsWhere({ id: scopeId }) };
  }
}

/** Marks read per fold. */
export const FOLD_BATCH = 200;

export interface FoldResult {
  marksFolded: number;
  rowsCreated: number;
  /** Stream channel ids of every row the fold dirtied. */
  dirtied: string[];
}

/**
 * Turns marks into dirty `ChatChannel` rows: resolves each group outside any
 * transaction, then creates missing rows, bumps `revision` and deletes exactly
 * the marks read, in one transaction. A mark written meanwhile survives.
 */
export async function foldChatDirtyMarks(
  opts: {
    limit?: number;
    only?: { scope: ChatDirtyScope; scopeId: string };
    pastDeadline?: () => boolean;
  } = {},
): Promise<FoldResult> {
  const marks = await prisma.chatChannelDirtyMark.findMany({
    where: opts.only ?? {},
    orderBy: { id: "asc" },
    take: opts.limit ?? FOLD_BATCH,
  });
  const groups = new Map<string, typeof marks>();
  for (const mark of marks) {
    const key = `${mark.scope}:${mark.scopeId}:${mark.userId ?? ""}`;
    groups.set(key, [...(groups.get(key) ?? []), mark]);
  }
  const creates = new Map<string, ChatChannelSeed>();
  const dirty = new Set<string>();
  const folded: string[] = [];
  let oldest: Date | null = null;
  for (const group of groups.values()) {
    if (opts.pastDeadline?.()) break;
    const [first] = group;
    const resolved = await resolveChatScope(
      first.scope,
      first.scopeId,
      first.userId,
    );
    for (const seed of resolved.creates)
      creates.set(seed.streamChannelId, seed);
    for (const id of resolved.dirty) dirty.add(id);
    for (const mark of group) {
      folded.push(mark.id);
      if (!oldest || mark.createdAt < oldest) oldest = mark.createdAt;
    }
  }
  if (folded.length === 0) {
    return { marksFolded: 0, rowsCreated: 0, dirtied: [] };
  }
  const dirtied = [...new Set([...dirty, ...creates.keys()])];
  const markedAt = oldest ?? new Date();
  const rowsCreated = await prisma.$transaction(async (tx) => {
    const created =
      creates.size === 0
        ? { count: 0 }
        : await tx.chatChannel.createMany({
            data: [...creates.values()].map((seed) => ({
              id: newId(),
              ...seed,
            })),
            skipDuplicates: true,
          });
    if (dirtied.length > 0) {
      await tx.$executeRaw`
        UPDATE "ChatChannel"
        SET "revision" = "revision" + 1,
            "dirtyAt" = COALESCE("dirtyAt", ${markedAt}),
            "dueAt" = LEAST(COALESCE("dueAt", now()), now()),
            "updatedAt" = now()
        WHERE "streamChannelId" = ANY(${dirtied}::text[])`;
    }
    await tx.chatChannelDirtyMark.deleteMany({ where: { id: { in: folded } } });
    return created.count;
  });
  return { marksFolded: folded.length, rowsCreated, dirtied };
}
