import type {
  ChatChannelKind,
  ChatFrozenReason,
  CollaboratorRole,
  MemberStatus,
  Prisma,
} from "@prisma/client";
import { z } from "zod";
import prisma from "@/lib/prisma";
import { AUDIT_ACTIONS } from "@/lib/enterprise/audit-actions";
import { paidParticipant } from "@/lib/booking/participants";
import { mentorshipPlanEnd } from "@/lib/booking/entitlement";
import { rolesWithOrgPermission } from "@/lib/auth/org-permissions";
import { bookingOrgId } from "@/lib/stream-utils";
import {
  dmEligibleStatusFilter,
  excludeNonDmDirectBooking,
  OPENABLE_EVENT_STATUSES,
} from "@/lib/stream/dm-eligibility-statuses";
import {
  chatClosesAt,
  frozenReason,
  LIVE_SESSION_WHERE,
  nextDueAt,
  purgeAt as purgeAtOf,
  type ChatWindow,
} from "./rules";

export type ChatMemberRole = "member" | "moderator";

export const CHAT_CHANNEL_RECORD_SELECT = {
  id: true,
  kind: true,
  streamChannelId: true,
  webinarId: true,
  classId: true,
  webinarPlanId: true,
  classPlanId: true,
  userLowId: true,
  userHighId: true,
  organizationId: true,
  revision: true,
  dirtyAt: true,
  attempts: true,
  lastSessionEndsAt: true,
  frozenAt: true,
  frozenReason: true,
  purgedAt: true,
  purgeStartedAt: true,
  purgeTaskId: true,
  streamCreatedAt: true,
  createdAt: true,
} satisfies Prisma.ChatChannelSelect;

export type ChatChannelRecord = Prisma.ChatChannelGetPayload<{
  select: typeof CHAT_CHANNEL_RECORD_SELECT;
}>;

export interface DesiredChatChannelState {
  /** Added when missing, with this channel role. */
  required: Map<string, ChatMemberRole>;
  /** May stay, but the job never adds them. */
  permitted: Set<string>;
  /** Whether the Stream channel should exist now. */
  exists: boolean;
  frozen: ChatFrozenReason | null;
  lastSessionEndsAt: Date | null;
  purgeAt: Date | null;
  nextDueAt: Date;
  channelType: "messaging" | "team";
  organizationId: string | null;
  /** What a create writes: the creator and the custom fields. */
  createdById: string | null;
  custom: Record<string, unknown>;
}

const MODERATOR_COLLABORATOR_ROLES = new Set<CollaboratorRole>([
  "CO_HOST",
  "CO_INSTRUCTOR",
  "MODERATOR",
]);

/** A membership in one of these states takes the person out of that organisation's chats. */
const LEFT_ORG_STATUSES = ["SUSPENDED", "REMOVED", "ERASED"] as const;

interface Draft {
  candidates: Map<string, ChatMemberRole>;
  permitted: Set<string>;
  /** A `DIRECT` side is erased or deleted; other kinds only drop the erased person. */
  memberErased: boolean;
  orgDeactivated: boolean;
  maintenance: boolean;
  eventCancelled: boolean;
  lastSessionEndsAt: Date | null;
  /** `DIRECT` only: the latest closing time among the pair's bookings, each with its own window. */
  closesAt: Date | null;
  /** The owner row is gone, so the stored date still dates the purge. */
  parentGone: boolean;
  organizationId: string | null;
  /** Candidates who are in only through a seat an organisation paid for, and that organisation. */
  seatSponsors: Map<string, string>;
  createdById: string | null;
  custom: Record<string, unknown>;
}

function emptyDraft(row: ChatChannelRecord): Draft {
  return {
    candidates: new Map(),
    permitted: new Set(),
    memberErased: false,
    orgDeactivated: false,
    maintenance: false,
    eventCancelled: false,
    lastSessionEndsAt: null,
    closesAt: null,
    parentGone: false,
    organizationId: row.organizationId,
    seatSponsors: new Map(),
    createdById: null,
    custom: {},
  };
}

function latest(...dates: (Date | null | undefined)[]): Date | null {
  const times = dates
    .filter((d): d is Date => d instanceof Date)
    .map((d) => d.getTime());
  return times.length === 0 ? null : new Date(Math.max(...times));
}

const lastLiveSession = {
  where: LIVE_SESSION_WHERE,
  orderBy: { endsAt: "desc" as const },
  take: 1,
  select: { endsAt: true },
};

// ---------------------------------------------------------------- DIRECT

function loadPairPeople(ids: string[]) {
  return prisma.user.findMany({
    where: { id: { in: ids } },
    relationLoadStrategy: "join",
    select: {
      id: true,
      erasedAt: true,
      expertProfile: { select: { id: true } },
      learnerProfile: { select: { id: true } },
    },
  });
}

function loadDirectBookings(experts: string[], learners: string[]) {
  const where = {
    status: dmEligibleStatusFilter(),
    ...excludeNonDmDirectBooking(),
    requestedById: { in: learners },
  };
  const appointment = {
    select: { organizationId: true, occurrences: lastLiveSession },
  };
  return Promise.all([
    prisma.consultation.findMany({
      where: {
        ...where,
        consultationPlan: { expertProfileId: { in: experts } },
      },
      relationLoadStrategy: "join",
      select: {
        requestedById: true,
        requestedAt: true,
        consultationPlan: {
          select: { expertProfileId: true, organizationId: true },
        },
        appointment,
      },
    }),
    prisma.mentorship.findMany({
      where: { ...where, mentorshipPlan: { expertProfileId: { in: experts } } },
      relationLoadStrategy: "join",
      select: {
        status: true,
        requestedById: true,
        requestedAt: true,
        planEndsAt: true,
        schedulingPeriodStartsAt: true,
        schedulingTimezone: true,
        mentorshipPlan: {
          select: {
            expertProfileId: true,
            organizationId: true,
            durationInMonths: true,
          },
        },
        appointment,
      },
    }),
  ]);
}

/**
 * A presenter's place: accepted, or an accepted place the platform removed (no
 * actor, as only the erasure does) from a now-erased presenter, so the pair's DM stays and reads erased.
 */
const PRESENTER_PLACE = {
  tier: "PRESENTER",
  OR: [
    { status: "ACCEPTED", expertProfile: { deletedAt: null } },
    {
      status: "REMOVED",
      acceptedAt: { not: null },
      endedByUserId: null,
      expertProfile: { user: { erasedAt: { not: null } } },
    },
  ],
} satisfies Prisma.CollaboratorWhereInput;

function eventPresenterPlanWhere(experts: string[]) {
  return {
    OR: [
      { expertProfileId: { in: experts } },
      {
        collaborators: {
          some: { expertProfileId: { in: experts }, ...PRESENTER_PLACE },
        },
      },
    ],
  };
}

function loadEventBookings(experts: string[], people: string[]) {
  const paidSeat = {
    role: "LEARNER" as const,
    ...paidParticipant(),
    userId: { in: people },
  };
  const where = {
    status: { in: [...OPENABLE_EVENT_STATUSES] },
    deletedAt: null,
    appointment: { deletedAt: null, participants: { some: paidSeat } },
  };
  const plan = {
    select: {
      expertProfileId: true,
      organizationId: true,
      collaborators: {
        where: PRESENTER_PLACE,
        select: { expertProfileId: true },
      },
    },
  };
  const appointment = {
    select: {
      organizationId: true,
      createdAt: true,
      occurrences: lastLiveSession,
      participants: {
        where: paidSeat,
        select: { userId: true, organizationId: true },
      },
    },
  };
  return Promise.all([
    prisma.webinar.findMany({
      where: { ...where, webinarPlan: eventPresenterPlanWhere(experts) },
      relationLoadStrategy: "join",
      select: { webinarPlan: plan, appointment },
    }),
    prisma.class.findMany({
      where: { ...where, classPlan: eventPresenterPlanWhere(experts) },
      relationLoadStrategy: "join",
      select: { classPlan: plan, appointment },
    }),
  ]);
}

/** One booking that ties an expert to a learner in a scope, and the session time it contributes. */
interface PairLink {
  expertProfileId: string;
  learnerProfileId?: string;
  learnerUserId?: string;
  presenterProfileIds?: string[];
  organizationId: string | null;
  /** The organisation that paid for the learner's seat; the link holds only while they stay in it. */
  sponsorOrganizationId?: string | null;
  lastSessionEndsAt: Date | null;
  /** How long this booking keeps the pair's chat open after that time. */
  window: ChatWindow;
}

type DirectBookings = Awaited<ReturnType<typeof loadDirectBookings>>;
type EventBookings = Awaited<ReturnType<typeof loadEventBookings>>;

function directLinks([consultations, mentorships]: DirectBookings): PairLink[] {
  const links: PairLink[] = consultations.map((c) => ({
    expertProfileId: c.consultationPlan.expertProfileId,
    learnerProfileId: c.requestedById,
    organizationId: bookingOrgId({
      consultationPlan: c.consultationPlan,
      appointment: c.appointment,
    }),
    lastSessionEndsAt: c.appointment?.occurrences[0]?.endsAt ?? c.requestedAt,
    // With no session to count from (a new time is being agreed), the booking keeps the longer window.
    window: c.appointment?.occurrences[0] ? "singleSession" : "mentorship",
  }));
  for (const m of mentorships) {
    // A paid mentorship keeps the conversation open through its paid period.
    const paidUntil = m.status === "APPROVED" ? mentorshipPlanEnd(m) : null;
    links.push({
      expertProfileId: m.mentorshipPlan.expertProfileId,
      learnerProfileId: m.requestedById,
      organizationId: bookingOrgId({
        mentorshipPlan: m.mentorshipPlan,
        appointment: m.appointment,
      }),
      lastSessionEndsAt: latest(
        m.appointment?.occurrences[0]?.endsAt ?? m.requestedAt,
        paidUntil,
      ),
      window: "mentorship",
    });
  }
  return links;
}

function eventLinks([webinars, classes]: EventBookings): PairLink[] {
  const events = [
    ...webinars.map((w) => ({
      plan: w.webinarPlan,
      appointment: w.appointment,
    })),
    ...classes.map((c) => ({ plan: c.classPlan, appointment: c.appointment })),
  ];
  const links: PairLink[] = [];
  for (const { plan, appointment } of events) {
    if (!plan.expertProfileId || !appointment) continue;
    for (const seat of appointment.participants) {
      links.push({
        expertProfileId: plan.expertProfileId,
        presenterProfileIds: plan.collaborators.map((c) => c.expertProfileId),
        learnerUserId: seat.userId,
        organizationId: bookingOrgId({ webinarPlan: plan, seat, appointment }),
        sponsorOrganizationId: seat.organizationId,
        lastSessionEndsAt:
          appointment.occurrences[0]?.endsAt ?? appointment.createdAt,
        // The event window is for the group's own chat; a seat keeps its direct chat for the long one.
        window: "mentorship",
      });
    }
  }
  return links;
}

interface PairPerson {
  id: string;
  erased: boolean;
  expertProfileId: string | null;
  learnerProfileId: string | null;
}

function linkJoins(link: PairLink, expert: PairPerson, learner: PairPerson) {
  const presents =
    expert.expertProfileId !== null &&
    (link.expertProfileId === expert.expertProfileId ||
      Boolean(link.presenterProfileIds?.includes(expert.expertProfileId)));
  if (!presents) return false;
  return link.learnerUserId
    ? link.learnerUserId === learner.id
    : link.learnerProfileId === learner.learnerProfileId;
}

function pairLinks(
  links: PairLink[],
  a: PairPerson,
  b: PairPerson,
  organizationId: string | null,
): PairLink[] {
  return links.filter(
    (link) =>
      link.organizationId === organizationId &&
      (linkJoins(link, a, b) || linkJoins(link, b, a)),
  );
}

/** Who has left which organisation, with that membership and its status, among these people and organisations. */
async function departures(
  orgIds: string[],
  userIds: string[],
): Promise<Map<string, { id: string; status: MemberStatus }>> {
  if (orgIds.length === 0 || userIds.length === 0) return new Map();
  const left = await prisma.orgMembership.findMany({
    where: {
      organizationId: { in: orgIds },
      userId: { in: userIds },
      status: { in: [...LEFT_ORG_STATUSES] },
    },
    select: { id: true, organizationId: true, userId: true, status: true },
  });
  return new Map(left.map((m) => [`${m.organizationId}:${m.userId}`, m]));
}

const erasureAuditDetails = z.object({
  previousStatus: z.string().nullish(),
});

/** The `ERASED` memberships the erasure took from `ACTIVE`, as its audit row records; any other, or one whose row was pruned, does not count. */
async function erasedWhileActive(
  membershipIds: string[],
): Promise<Set<string>> {
  if (membershipIds.length === 0) return new Set();
  const rows = await prisma.orgAuditLog.findMany({
    where: {
      targetOrgMembershipId: { in: membershipIds },
      action: AUDIT_ACTIONS.SYSTEM.USER_ERASURE_PROCESSED,
    },
    select: { targetOrgMembershipId: true, details: true },
  });
  return new Set(
    rows.flatMap((r) =>
      erasureAuditDetails.safeParse(r.details).data?.previousStatus ===
        "ACTIVE" && r.targetOrgMembershipId
        ? [r.targetOrgMembershipId]
        : [],
    ),
  );
}

/**
 * Drops the links whose seat an organisation paid for once the learner has left it. A seat
 * still counts when the erasure itself ended an active membership, so the pair reads erased.
 */
async function withoutDepartedSponsors(links: PairLink[]): Promise<PairLink[]> {
  const sponsored = links.filter((l) => l.sponsorOrganizationId);
  const left = await departures(
    [...new Set(sponsored.flatMap((l) => l.sponsorOrganizationId ?? []))],
    [...new Set(sponsored.flatMap((l) => l.learnerUserId ?? []))],
  );
  const erasedHere = await erasedWhileActive(
    [...left.values()].filter((m) => m.status === "ERASED").map((m) => m.id),
  );
  return links.filter((l) => {
    const membership = left.get(
      `${l.sponsorOrganizationId}:${l.learnerUserId}`,
    );
    return !membership || erasedHere.has(membership.id);
  });
}

async function draftDirect(
  rows: ChatChannelRecord[],
  drafts: Map<string, Draft>,
): Promise<void> {
  const ids = [
    ...new Set(rows.flatMap((r) => [r.userLowId, r.userHighId])),
  ].filter((id): id is string => Boolean(id));
  const people = new Map(
    (await loadPairPeople(ids)).map((u) => [
      u.id,
      {
        id: u.id,
        erased: u.erasedAt !== null,
        expertProfileId: u.expertProfile?.id ?? null,
        learnerProfileId: u.learnerProfile?.id ?? null,
      },
    ]),
  );
  const experts = [...people.values()].flatMap((p) => p.expertProfileId ?? []);
  const learners = [...people.values()].flatMap(
    (p) => p.learnerProfileId ?? [],
  );
  const links =
    experts.length === 0
      ? []
      : [
          ...directLinks(await loadDirectBookings(experts, learners)),
          ...(await withoutDepartedSponsors(
            eventLinks(await loadEventBookings(experts, ids)),
          )),
        ];
  for (const row of rows) {
    const draft = emptyDraft(row);
    drafts.set(row.id, draft);
    const a = row.userLowId ? people.get(row.userLowId) : undefined;
    const b = row.userHighId ? people.get(row.userHighId) : undefined;
    // An organisation row whose organisation was deleted keeps its id but loses its scope.
    draft.orgDeactivated =
      !row.organizationId && row.streamChannelId.startsWith("dmo-");
    if (!a || !b) {
      draft.memberErased = true;
      draft.parentGone = true;
      continue;
    }
    const joined = pairLinks(links, a, b, row.organizationId);
    draft.lastSessionEndsAt = latest(...joined.map((l) => l.lastSessionEndsAt));
    draft.closesAt = latest(
      ...joined.map((l) => chatClosesAt(l.window, l.lastSessionEndsAt)),
    );
    draft.createdById = a.id;
    // Read from the pair, not its links; the erased person then drops out as out of scope.
    draft.memberErased = a.erased || b.erased;
    if (joined.length > 0 && !draft.orgDeactivated) {
      draft.candidates.set(a.id, "member");
      draft.candidates.set(b.id, "member");
    }
  }
}

// ---------------------------------------------------------------- EVENT

const eventPlanSelect = {
  select: {
    title: true,
    organizationId: true,
    expertProfile: { select: { userId: true, deletedAt: true } },
    collaborators: {
      where: {
        status: "ACCEPTED" as const,
        expertProfile: { deletedAt: null },
      },
      select: { role: true, expertProfile: { select: { userId: true } } },
    },
  },
};

// Built per call: the seat predicate comes from a module that reaches this one through the booking transitions.
const eventAppointmentSelect = () => ({
  select: {
    id: true,
    deletedAt: true,
    organizationId: true,
    occurrences: lastLiveSession,
    _count: { select: { occurrences: { where: { deletedAt: null } } } },
    participants: {
      where: { role: "LEARNER" as const, ...paidParticipant() },
      select: { userId: true, organizationId: true },
    },
  },
});

function loadEvents(webinarIds: string[], classIds: string[]) {
  return Promise.all([
    webinarIds.length === 0
      ? []
      : prisma.webinar.findMany({
          where: { id: { in: webinarIds } },
          relationLoadStrategy: "join",
          select: {
            id: true,
            status: true,
            deletedAt: true,
            webinarPlan: eventPlanSelect,
            appointment: eventAppointmentSelect(),
          },
        }),
    classIds.length === 0
      ? []
      : prisma.class.findMany({
          where: { id: { in: classIds } },
          relationLoadStrategy: "join",
          select: {
            id: true,
            status: true,
            deletedAt: true,
            schedulingPeriodEndsAt: true,
            classPlan: eventPlanSelect,
            appointment: eventAppointmentSelect(),
          },
        }),
  ]);
}

async function appointmentsInMaintenance(ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const rooms = await prisma.meeting.findMany({
    where: {
      maintenanceChannelFrozenAt: { not: null },
      maintenanceChannelRecoveredAt: null,
      occurrence: { appointmentId: { in: ids } },
    },
    relationLoadStrategy: "join",
    select: { occurrence: { select: { appointmentId: true } } },
  });
  return new Set(rooms.map((r) => r.occurrence.appointmentId));
}

type LoadedEvent = {
  id: string;
  status: string;
  deletedAt: Date | null;
  schedulingPeriodEndsAt?: Date | null;
  plan: Prisma.WebinarPlanGetPayload<typeof eventPlanSelect>;
  appointment: Prisma.AppointmentGetPayload<
    ReturnType<typeof eventAppointmentSelect>
  > | null;
};

function fillEventDraft(
  draft: Draft,
  event: LoadedEvent,
  type: "webinar" | "class",
  maintenance: Set<string>,
): void {
  const { plan, appointment } = event;
  draft.organizationId = bookingOrgId({ webinarPlan: plan, appointment });
  draft.eventCancelled =
    event.status === "CANCELLED" || event.deletedAt !== null;
  draft.maintenance = appointment ? maintenance.has(appointment.id) : false;
  draft.lastSessionEndsAt =
    appointment?.occurrences[0]?.endsAt ?? event.schedulingPeriodEndsAt ?? null;
  draft.custom = { name: plan.title, [`${type}_id`]: event.id };
  const host = plan.expertProfile;
  if (host && !host.deletedAt) {
    draft.candidates.set(host.userId, "moderator");
    draft.createdById = host.userId;
  }
  const seatsCount =
    appointment && !appointment.deletedAt && appointment._count.occurrences > 0;
  for (const seat of seatsCount ? appointment.participants : []) {
    if (draft.candidates.has(seat.userId)) continue;
    draft.candidates.set(seat.userId, "member");
    if (seat.organizationId) {
      draft.seatSponsors.set(seat.userId, seat.organizationId);
    }
  }
  for (const c of plan.collaborators) {
    draft.seatSponsors.delete(c.expertProfile.userId);
    draft.candidates.set(
      c.expertProfile.userId,
      MODERATOR_COLLABORATOR_ROLES.has(c.role) ? "moderator" : "member",
    );
  }
  draft.createdById ??= draft.candidates.keys().next().value ?? null;
}

async function draftEvents(
  rows: ChatChannelRecord[],
  drafts: Map<string, Draft>,
): Promise<void> {
  const [webinars, classes] = await loadEvents(
    rows.flatMap((r) => r.webinarId ?? []),
    rows.flatMap((r) => r.classId ?? []),
  );
  const events = new Map<string, LoadedEvent>([
    ...webinars.map((w) => [w.id, { ...w, plan: w.webinarPlan }] as const),
    ...classes.map((c) => [c.id, { ...c, plan: c.classPlan }] as const),
  ]);
  const maintenance = await appointmentsInMaintenance(
    [...events.values()].flatMap((e) => e.appointment?.id ?? []),
  );
  for (const row of rows) {
    const draft = emptyDraft(row);
    drafts.set(row.id, draft);
    const eventId = row.webinarId ?? row.classId;
    const event = eventId ? events.get(eventId) : undefined;
    if (!event) {
      draft.eventCancelled = true;
      draft.parentGone = true;
      continue;
    }
    fillEventDraft(
      draft,
      event,
      row.webinarId ? "webinar" : "class",
      maintenance,
    );
  }
}

// ---------------------------------------------------------------- PLAN_TEAM

const teamPlanSelect = {
  id: true,
  title: true,
  organizationId: true,
  expertProfile: { select: { userId: true, deletedAt: true } },
  collaborators: {
    where: { status: "ACCEPTED" as const, expertProfile: { deletedAt: null } },
    select: { expertProfile: { select: { userId: true } } },
  },
};

const liveEventSessions = {
  where: { status: { not: "CANCELLED" as const }, deletedAt: null },
  select: { appointment: { select: { occurrences: lastLiveSession } } },
};

function loadPlans(webinarPlanIds: string[], classPlanIds: string[]) {
  return Promise.all([
    webinarPlanIds.length === 0
      ? []
      : prisma.webinarPlan.findMany({
          where: { id: { in: webinarPlanIds } },
          relationLoadStrategy: "join",
          select: { ...teamPlanSelect, webinars: liveEventSessions },
        }),
    classPlanIds.length === 0
      ? []
      : prisma.classPlan.findMany({
          where: { id: { in: classPlanIds } },
          relationLoadStrategy: "join",
          select: { ...teamPlanSelect, classes: liveEventSessions },
        }),
  ]);
}

type LoadedWebinarPlan = Awaited<ReturnType<typeof loadPlans>>[0][number];
type TeamPlan = Omit<LoadedWebinarPlan, "webinars"> & {
  events: LoadedWebinarPlan["webinars"];
  type: "webinar" | "class";
};

/** The organisation roles that may read a plan's team chat. */
const TEAM_CHAT_READER_ROLES = [
  ...new Set([
    ...rolesWithOrgPermission("messaging.read"),
    ...rolesWithOrgPermission("catalog.manage"),
  ]),
];

/** Active members of these organisations who may read a plan's team chat. */
async function orgOperators(orgIds: string[]): Promise<Map<string, string[]>> {
  const byOrg = new Map<string, string[]>();
  if (orgIds.length === 0) return byOrg;
  const memberships = await prisma.orgMembership.findMany({
    where: {
      organizationId: { in: orgIds },
      status: "ACTIVE",
      role: { in: TEAM_CHAT_READER_ROLES },
    },
    select: { organizationId: true, userId: true },
  });
  for (const m of memberships) {
    byOrg.set(m.organizationId, [
      ...(byOrg.get(m.organizationId) ?? []),
      m.userId,
    ]);
  }
  return byOrg;
}

async function draftTeams(
  rows: ChatChannelRecord[],
  drafts: Map<string, Draft>,
): Promise<void> {
  const [webinarPlans, classPlans] = await loadPlans(
    rows.flatMap((r) => r.webinarPlanId ?? []),
    rows.flatMap((r) => r.classPlanId ?? []),
  );
  const plans = new Map<string, TeamPlan>();
  for (const p of webinarPlans)
    plans.set(p.id, { ...p, events: p.webinars, type: "webinar" });
  for (const p of classPlans)
    plans.set(p.id, { ...p, events: p.classes, type: "class" });
  const operators = await orgOperators(
    [...plans.values()].flatMap((p) => p.organizationId ?? []),
  );
  for (const row of rows) {
    const draft = emptyDraft(row);
    drafts.set(row.id, draft);
    const plan = plans.get(row.webinarPlanId ?? row.classPlanId ?? "");
    if (!plan) {
      draft.parentGone = true;
      continue;
    }
    draft.organizationId = plan.organizationId;
    draft.custom = {
      name: `${plan.title} - Collaborators`,
      [`${plan.type}_plan_id`]: plan.id,
      is_collaborator_channel: true,
    };
    draft.lastSessionEndsAt = latest(
      ...plan.events.map((e) => e.appointment?.occurrences[0]?.endsAt),
    );
    if (plan.expertProfile && !plan.expertProfile.deletedAt) {
      draft.candidates.set(plan.expertProfile.userId, "moderator");
      draft.createdById = plan.expertProfile.userId;
    }
    for (const c of plan.collaborators) {
      if (!draft.candidates.has(c.expertProfile.userId)) {
        draft.candidates.set(c.expertProfile.userId, "member");
      }
    }
    draft.createdById ??= draft.candidates.keys().next().value ?? null;
    for (const id of operators.get(plan.organizationId ?? "") ?? []) {
      draft.permitted.add(id);
    }
  }
}

// ---------------------------------------------------------------- finish

async function applyPeopleAndOrgs(drafts: Draft[]): Promise<void> {
  const people = [
    ...new Set(drafts.flatMap((d) => [...d.candidates.keys(), ...d.permitted])),
  ];
  const orgIds = [...new Set(drafts.flatMap((d) => d.organizationId ?? []))];
  const sponsorIds = drafts.flatMap((d) => [...d.seatSponsors.values()]);
  const [erased, orgs, left] = await Promise.all([
    people.length === 0
      ? []
      : prisma.user.findMany({
          where: { id: { in: people }, erasedAt: { not: null } },
          select: { id: true },
        }),
    orgIds.length === 0
      ? []
      : prisma.organization.findMany({
          where: { id: { in: orgIds } },
          select: { id: true, status: true, deletedAt: true },
        }),
    departures([...new Set([...orgIds, ...sponsorIds])], people),
  ]);
  const erasedIds = new Set(erased.map((u) => u.id));
  const liveOrgs = new Map(orgs.map((o) => [o.id, o]));
  for (const draft of drafts) {
    const org = draft.organizationId
      ? liveOrgs.get(draft.organizationId)
      : null;
    if (
      draft.organizationId &&
      (!org || org.status === "DEACTIVATED" || org.deletedAt)
    ) {
      draft.orgDeactivated = true;
    }
    const outOfScope = (id: string) =>
      erasedIds.has(id) ||
      left.has(`${draft.organizationId}:${id}`) ||
      left.has(`${draft.seatSponsors.get(id)}:${id}`);
    for (const id of [...draft.candidates.keys()]) {
      if (outOfScope(id)) draft.candidates.delete(id);
    }
    for (const id of [...draft.permitted]) {
      if (outOfScope(id)) draft.permitted.delete(id);
    }
  }
}

function finish(
  row: ChatChannelRecord,
  draft: Draft,
  now: Date,
): DesiredChatChannelState {
  const lastSessionEndsAt = draft.parentGone
    ? (row.lastSessionEndsAt ?? row.createdAt)
    : (draft.lastSessionEndsAt ??
      row.lastSessionEndsAt ??
      (row.kind === "DIRECT" ? row.createdAt : null));
  // With no booking left to name a window, the stored date takes the short one.
  const readOnlyAt =
    row.kind === "DIRECT"
      ? (draft.closesAt ?? chatClosesAt("singleSession", lastSessionEndsAt))
      : chatClosesAt("event", lastSessionEndsAt);
  const purgeAt = purgeAtOf(lastSessionEndsAt);
  const frozen = frozenReason({ ...draft, readOnlyAt }, now);
  const required = new Map(draft.candidates);
  const permitted = new Set(draft.permitted);
  // A pair with an erased side keeps the other person, read-only, and adds nobody.
  if (row.kind === "DIRECT" && draft.memberErased) {
    for (const id of required.keys()) permitted.add(id);
    required.clear();
  }
  const purged = purgeAt !== null && now >= purgeAt;
  const minimum = row.kind === "DIRECT" ? 2 : 1;
  return {
    required,
    permitted,
    exists: !purged && required.size >= minimum,
    frozen,
    lastSessionEndsAt,
    purgeAt,
    nextDueAt: nextDueAt({ readOnlyAt, purgeAt, frozen }, now),
    channelType: channelTypeOf(row.kind),
    organizationId: draft.organizationId,
    createdById: draft.createdById,
    custom: draft.custom,
  };
}

export function channelTypeOf(kind: ChatChannelKind): "messaging" | "team" {
  return kind === "EVENT" ? "team" : "messaging";
}

/**
 * What each row's Stream channel should look like now, read from Postgres in a
 * few joined statements per kind for the whole batch: who must be in it, who
 * may stay, whether it exists, and why it is read-only.
 */
export async function desiredChatChannelStates(
  rows: ChatChannelRecord[],
  now: Date,
): Promise<Map<string, DesiredChatChannelState>> {
  const drafts = new Map<string, Draft>();
  const ofKind = (kind: ChatChannelKind) => rows.filter((r) => r.kind === kind);
  await Promise.all([
    ofKind("DIRECT").length > 0 ? draftDirect(ofKind("DIRECT"), drafts) : null,
    ofKind("EVENT").length > 0 ? draftEvents(ofKind("EVENT"), drafts) : null,
    ofKind("PLAN_TEAM").length > 0
      ? draftTeams(ofKind("PLAN_TEAM"), drafts)
      : null,
  ]);
  await applyPeopleAndOrgs([...drafts.values()]);
  const states = new Map<string, DesiredChatChannelState>();
  for (const row of rows) {
    const draft = drafts.get(row.id);
    if (draft) states.set(row.id, finish(row, draft, now));
  }
  return states;
}
