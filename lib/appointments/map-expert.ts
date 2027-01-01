/**
 * Expert mapper: the flat TAppointment[] list (getExpertAppointments)
 * plus the trials / unscheduled-events side-queries → AppointmentVM[].
 * Mentorship and class appointments sharing a parent collapse to ONE group
 * row (the old AppointmentGroupCard grouping), with per-session detail in
 * vm.occurrences.
 */

import { withLapsedMoveRestored } from "@/lib/appointments/lapsed-move";
import { placeableNow } from "@/lib/booking/entitlement";
import type { TAppointment, TAppointmentWithSeats } from "@/types/appointment";
import { deriveBucket } from "./bucket";
import {
  classProgress,
  classSessionCount,
  classTakesSessions,
} from "./class-progress";
import {
  bucketFactsOf,
  listStatusFacts,
  planEndedOf,
  trialHoldFacts,
} from "./list-status-facts";
import { occurrencesOfAppointment } from "./occurrences";
import {
  getAnchorTime,
  isOccurrenceOver,
  liveOccurrences,
} from "./occurrences";
import { bookingEntitlement, planStandingOf } from "./presentation-input";
import { normalizeStatus } from "./status";
import { awaitsFirstTimes, planProgressOf } from "./mentorship-progress";
import { trialMeta } from "./trial-labels";
import { bookingStatus, type BookingStatus } from "./booking-status";
import {
  sortOccurrences,
  toDate,
  type AppointmentVM,
  type PersonVM,
} from "./view-model";

/* Structural inputs for the expert list rows; lib stays route-agnostic
 * and imports nothing from an app route. */

export interface ExpertTrialLike {
  id: string;
  status: string;
  /** When a paid trial's held time releases unpaid. */
  paymentDueAt?: Date | string | null;
  learnerProfile: {
    id: string;
    user: { id: string; name: string; image: string | null };
  };
  mentorshipPlan: {
    id: string;
    title: string;
    trialPricePaise?: number | null;
  };
  appointment: {
    id: string;
    occurrences: Array<{
      id: string;
      startsAt: string | Date;
      endsAt: string | Date;
      isTentative?: boolean;
      completionStatus?: string | null;
      outcome?: string | null;
      meeting?: {
        id: string;
        endedAt: Date | string | null;
        endedReason: string | null;
      } | null;
    }>;
  } | null;
}

export interface UnscheduledClassLike {
  id: string;
  status: string;
  classPlan: {
    id: string;
    title: string;
    sessionsPerWeek: number;
    sessionDurationInHours: number;
    totalSessions: number;
    expertProfile?: { user?: { name: string; image: string | null } };
  };
}

export interface UnscheduledWebinarLike {
  id: string;
  status: string;
  webinarPlan: {
    id: string;
    title: string;
    durationInHours: number;
    expertProfile?: { user?: { name: string; image: string | null } };
  };
}

export interface ExpertAppointmentsInput {
  appointments: TAppointmentWithSeats[];
  scheduledTrials?: ExpertTrialLike[];
  unscheduledClasses?: UnscheduledClassLike[];
  unscheduledWebinars?: UnscheduledWebinarLike[];
  /** The signed-in user, so an open move is filed by who answers it. */
  viewerUserId?: string | null;
  /** Viewer's expertProfile id — resolves their collaborator role. */
  expertId: string;
}

function person(
  user: { name?: string | null; image?: string | null } | null | undefined,
  fallback = "Unknown User",
): PersonVM {
  return { name: user?.name ?? fallback, image: user?.image ?? null };
}

type AppointmentWithTrial = TAppointment & {
  trial?: {
    id?: string;
    status?: string | null;
    mentorshipPlan?: { title?: string | null } | null;
    learnerProfile?: {
      user?: { name?: string | null; image?: string | null } | null;
    } | null;
  } | null;
};

/** Title + counterpart + lifecycle status live on the polymorphic parent. */
function eventFacts(
  appointment: TAppointment,
  expertId?: string,
): {
  title: string;
  counterpart: PersonVM;
  status: string;
} {
  const appt = appointment as AppointmentWithTrial;
  switch (appointment.appointmentType) {
    case "CONSULTATION":
      return {
        title:
          appointment.consultation?.consultationPlan?.title ?? "Consultation",
        counterpart: person(appointment.consultation?.requestedBy?.user),
        status: normalizeStatus(appointment.consultation?.status?.toString()),
      };
    case "MENTORSHIP":
      return {
        title: appointment.mentorship?.mentorshipPlan?.title ?? "Mentorship",
        counterpart: person(appointment.mentorship?.requestedBy?.user),
        status: normalizeStatus(appointment.mentorship?.status?.toString()),
      };
    case "WEBINAR": {
      const plan = appointment.webinar?.webinarPlan;
      const isCollaborator =
        Boolean(expertId) &&
        Boolean(plan?.expertProfileId) &&
        plan?.expertProfileId !== expertId;
      return {
        title: plan?.title ?? "Webinar",
        counterpart: isCollaborator
          ? person(plan?.expertProfile?.user, "Host")
          : {
              name: "Registered attendees",
              image: plan?.expertProfile?.user?.image ?? null,
              audience: true,
            },
        status: normalizeStatus(appointment.webinar?.status?.toString()),
      };
    }
    case "CLASS": {
      const plan = appointment.class?.classPlan;
      const isCollaborator =
        Boolean(expertId) &&
        Boolean(plan?.expertProfileId) &&
        plan?.expertProfileId !== expertId;
      return {
        title: plan?.title ?? "Class",
        counterpart: isCollaborator
          ? person(plan?.expertProfile?.user, "Host")
          : {
              name: "Enrolled learners",
              image: plan?.expertProfile?.user?.image ?? null,
              audience: true,
            },
        status: normalizeStatus(appointment.class?.status?.toString()),
      };
    }
    case "TRIAL":
      return {
        title: appt.trial?.mentorshipPlan?.title ?? "Trial",
        counterpart: person(appt.trial?.learnerProfile?.user),
        status: normalizeStatus(appt.trial?.status?.toString()),
      };
    default:
      return {
        title: "Session",
        counterpart: person(null),
        status: "",
      };
  }
}

/** Lifecycle status of an appointment's owning event — for surfaces (home
 *  tab) that render a status pill for a bare TAppointment. */
export function getAppointmentLifecycleStatus(
  appointment: TAppointment,
): string {
  return eventFacts(appointment).status;
}

/** The expert Home's status for a bare appointment, an open move included. */
export function expertHomeStatus(
  stored: TAppointment,
  now: Date = new Date(),
): BookingStatus {
  // A lapsed move reads as the original, as the list shows it.
  const appointment = withLapsedMoveRestored(stored, now);
  return bookingStatus(
    {
      kind: appointment.appointmentType,
      status: getAppointmentLifecycleStatus(appointment),
      source:
        appointment.consultation?.bookingSource ??
        appointment.mentorship?.bookingSource,
      reschedule: listStatusFacts(appointment, []).reschedule,
    },
    "EXPERT",
  );
}

interface PlanCollaboratorLike {
  expertProfileId: string;
  role: string;
}

/** The viewer's role on a collaborative webinar/class (HOST for the plan
 *  owner when collaborators exist, the collaborator role otherwise). Mirrors
 *  appointmentHelpers.getCollaboratorRole. */
function collaboratorRoleOf(
  appointment: TAppointment,
  expertId: string,
): string | null {
  const plan =
    appointment.appointmentType === "WEBINAR"
      ? appointment.webinar?.webinarPlan
      : appointment.appointmentType === "CLASS"
        ? appointment.class?.classPlan
        : null;
  if (!plan) return null;
  const collaborators = (plan as { collaborators?: PlanCollaboratorLike[] })
    .collaborators;
  if (plan.expertProfileId === expertId) {
    return Array.isArray(collaborators) && collaborators.length > 0
      ? "HOST"
      : null;
  }
  if (Array.isArray(collaborators)) {
    const collab = collaborators.find((c) => c.expertProfileId === expertId);
    if (collab) return collab.role;
  }
  return null;
}

function firstSlotTime(appointment: TAppointment): number {
  const slot = appointment.occurrences?.[0];
  return slot ? toDate(slot.startsAt).getTime() : Infinity;
}

function nextActionableChild(
  children: TAppointment[],
  now: Date,
): TAppointment | undefined {
  const sorted = [...children].sort(
    (a, b) => firstSlotTime(a) - firstSlotTime(b),
  );
  return (
    sorted.find((c) =>
      occurrencesOfAppointment(c).some((s) => !isOccurrenceOver(s, now)),
    ) ??
    sorted.find((c) => (c.occurrences?.length ?? 0) > 0) ??
    sorted[0]
  );
}

function liveSeatsOf(rows: TAppointmentWithSeats[]): number {
  return rows.reduce((sum, row) => sum + (row._count?.participants ?? 0), 0);
}

function mapSingle(
  appointment: TAppointmentWithSeats,
  expertId: string,
  now: Date,
  viewerUserId?: string | null,
): AppointmentVM {
  const occurrences = sortOccurrences(occurrencesOfAppointment(appointment));
  const { title, counterpart, status } = eventFacts(appointment, expertId);
  const kind = appointment.appointmentType;
  const source =
    appointment.consultation?.bookingSource ??
    appointment.mentorship?.bookingSource ??
    null;
  const facts = listStatusFacts(appointment, occurrences, {
    side: "EXPERT",
    userId: viewerUserId,
  });
  return {
    id: `appointment-${appointment.id}`,
    // Always the viewing expert: this is their own list.
    expertProfileId: expertId,
    appointmentId: appointment.id,
    kind: appointment.appointmentType as AppointmentVM["kind"],
    title,
    counterpart,
    status,
    ...deriveBucket(
      {
        status,
        occurrences,
        ...bucketFactsOf({ kind, source }, facts, now),
      },
      "expert",
    ),
    nextAt: getAnchorTime(occurrences, now),
    occurrences,
    group: null,
    meta: null,
    organizationId: appointment.organizationId ?? null,
    pendingPaymentUrl: null,
    bookingSource: source,
    ...facts,
    planEnded: planEndedOf(appointment.mentorship, now),
    collaborators: [],
    collaboratorRole: collaboratorRoleOf(appointment, expertId),
    raw: {
      appointment,
      source: appointment,
      liveSeats: liveSeatsOf([appointment]),
    },
  };
}

/**
 * What the allocate page would place on a mentorship now. A lapsed move reads
 * as restored in this list but stays open for that page until its sweep.
 */
function sessionsToPlaceOf(
  children: TAppointmentWithSeats[],
  moveLapsed: boolean,
  now: Date,
): number | undefined {
  const first = children[0];
  const entitlement = bookingEntitlement(
    {
      appointmentType: first.appointmentType,
      mentorship: first.mentorship,
      occurrences: children.flatMap((c) => c.occurrences ?? []),
    },
    now,
  );
  if (!entitlement) return undefined;
  return moveLapsed ? 0 : placeableNow(entitlement);
}

function mapGroup(
  children: TAppointmentWithSeats[],
  expertId: string,
  now: Date,
  viewerUserId: string | null | undefined,
  moveLapsed: boolean,
): AppointmentVM {
  const first = children[0];
  const occurrences = sortOccurrences(
    children.flatMap((c) => occurrencesOfAppointment(c)),
  );
  const { title, counterpart, status } = eventFacts(first, expertId);
  const live = liveOccurrences(occurrences);
  const counted = classSessionCount(
    null,
    children.flatMap((c) => c.occurrences ?? []),
    live,
    now,
  );
  // A class that can still take sessions counts against its plan, so a partly
  // scheduled one shows what is missing.
  const classPlanSessions =
    first.appointmentType === "CLASS" &&
    classTakesSessions(first.class, liveSeatsOf(children), now)
      ? first.class?.classPlan?.totalSessions
      : undefined;
  const classPlan =
    classPlanSessions === undefined
      ? null
      : classProgress(occurrences, classPlanSessions);
  // A mentorship counts its sold plan and held sessions; a class its live rows.
  const group =
    first.appointmentType === "MENTORSHIP"
      ? planProgressOf({
          mentorship: first.mentorship,
          status,
          appointments: children,
          live,
        })
      : classPlan
        ? {
            total: classPlan.total,
            completed: counted.completed,
            scheduled: classPlan.scheduled,
          }
        : counted;
  const target = nextActionableChild(children, now);
  const source = first.mentorship?.bookingSource ?? null;
  const facts = listStatusFacts(first, occurrences, {
    side: "EXPERT",
    userId: viewerUserId,
  });
  const groupId =
    first.appointmentType === "MENTORSHIP"
      ? `mentorship-${first.mentorshipId}`
      : `class-${first.classId}`;
  return {
    id: groupId,
    // Always the viewing expert: this is their own list.
    expertProfileId: expertId,
    appointmentId: target?.id ?? first.id,
    kind: first.appointmentType as AppointmentVM["kind"],
    title,
    counterpart,
    status,
    ...deriveBucket(
      {
        status,
        occurrences,
        ...bucketFactsOf(
          {
            kind: first.appointmentType,
            source,
            plan: planStandingOf(
              {
                appointmentType: first.appointmentType,
                mentorship: first.mentorship,
                occurrences: children.flatMap((c) => c.occurrences ?? []),
              },
              now,
            ),
          },
          facts,
          now,
        ),
      },
      "expert",
    ),
    bookingSource: source,
    ...facts,
    planEnded: planEndedOf(first.mentorship, now),
    sessionsToPlace: sessionsToPlaceOf(children, moveLapsed, now),
    parkedSessions: children.reduce((n, c) => n + (c.parkedSessions ?? 0), 0),
    nextAt: getAnchorTime(occurrences, now),
    occurrences,
    group,
    // An open move waits for an answer, not for times.
    meta:
      !facts.reschedule &&
      awaitsFirstTimes({
        kind: first.appointmentType,
        status,
        paid: facts.paid,
        liveSessions: live.length,
      })
        ? "Paid, needs times"
        : null,
    organizationId: first.organizationId ?? null,
    pendingPaymentUrl: null,
    collaborators: [],
    collaboratorRole: collaboratorRoleOf(first, expertId),
    raw: {
      appointment: target ?? first,
      groupAppointments: children,
      source: first,
      liveSeats: liveSeatsOf(children),
    },
  };
}

function mapTrial(
  t: ExpertTrialLike,
  expertId: string,
  now: Date,
): AppointmentVM {
  const slotsOfAppointment = (t.appointment?.occurrences ?? []).map((slot) => ({
    ...slot,
    isTentative: slot.isTentative ?? false,
  }));
  const occurrences = occurrencesOfAppointment(
    t.appointment
      ? {
          id: t.appointment.id,
          occurrences: slotsOfAppointment,
        }
      : null,
  );
  const status = normalizeStatus(t.status);
  const hold = trialHoldFacts(t as Parameters<typeof trialHoldFacts>[0]);
  const trialAppointment = t.appointment
    ? ({
        id: t.appointment.id,
        appointmentType: "TRIAL",
        occurrences: slotsOfAppointment,
        trial: t,
      } as unknown as TAppointment)
    : undefined;
  return {
    id: `trial-${t.id}`,
    trialId: t.id,
    // Always the viewing expert: this is their own list.
    expertProfileId: expertId,
    appointmentId: t.appointment?.id ?? null,
    kind: "TRIAL",
    title: t.mentorshipPlan.title,
    counterpart: person(t.learnerProfile.user),
    status,
    ...deriveBucket(
      { status, occurrences, ...bucketFactsOf({ kind: "TRIAL" }, hold, now) },
      "expert",
    ),
    ...hold,
    nextAt: getAnchorTime(occurrences, now),
    occurrences,
    group: null,
    meta: trialMeta(t.mentorshipPlan.trialPricePaise ?? null, null),
    organizationId: null,
    pendingPaymentUrl: null,
    collaborators: [],
    collaboratorRole: null,
    raw: {
      appointment: trialAppointment,
      source: t,
    },
  };
}

function mapUnscheduledClass(
  c: UnscheduledClassLike,
  expertId: string,
  now: Date,
): AppointmentVM {
  const status = normalizeStatus(c.status);
  const plan = c.classPlan;
  return {
    id: `unscheduled-class-${c.id}`,
    // Always the viewing expert: this is their own list.
    expertProfileId: expertId,
    appointmentId: null,
    kind: "CLASS",
    title: plan.title,
    counterpart: {
      name: "Enrolled learners",
      image: plan.expertProfile?.user?.image ?? null,
      audience: true,
    },
    status,
    ...deriveBucket(
      { status, occurrences: [], isUnscheduled: true, now },
      "expert",
    ),
    nextAt: null,
    occurrences: [],
    group: { total: plan.totalSessions, completed: 0, scheduled: 0 },
    meta: `${plan.sessionsPerWeek} meeting${plan.sessionsPerWeek !== 1 ? "s" : ""}/week · ${plan.totalSessions} sessions · ${plan.sessionDurationInHours}h each`,
    organizationId: null,
    pendingPaymentUrl: null,
    collaborators: [],
    collaboratorRole: null,
    raw: { source: c },
  };
}

function mapUnscheduledWebinar(
  w: UnscheduledWebinarLike,
  expertId: string,
  now: Date,
): AppointmentVM {
  const status = normalizeStatus(w.status);
  return {
    id: `unscheduled-webinar-${w.id}`,
    // Always the viewing expert: this is their own list.
    expertProfileId: expertId,
    appointmentId: null,
    kind: "WEBINAR",
    title: w.webinarPlan.title,
    counterpart: {
      name: "Registered attendees",
      image: w.webinarPlan.expertProfile?.user?.image ?? null,
      audience: true,
    },
    status,
    ...deriveBucket(
      { status, occurrences: [], isUnscheduled: true, now },
      "expert",
    ),
    nextAt: null,
    occurrences: [],
    group: null,
    meta: `Single session · ${w.webinarPlan.durationInHours}h`,
    organizationId: null,
    pendingPaymentUrl: null,
    collaborators: [],
    collaboratorRole: null,
    raw: { source: w },
  };
}

/** The list row a stored appointment is drawn in: one per mentorship or class, else its own. */
function listRowKeyOf(appointment: TAppointment): string {
  if (appointment.appointmentType === "MENTORSHIP" && appointment.mentorshipId)
    return `mentorship-${appointment.mentorshipId}`;
  if (appointment.appointmentType === "CLASS" && appointment.classId)
    return `class-${appointment.classId}`;
  return `single-${appointment.id}`;
}

/**
 * The stored rows under their list rows, each read as of `now` (a lapsed move
 * as restored); `lapsedMoves` names the list rows that held one.
 */
function groupListRows(
  rows: TAppointmentWithSeats[],
  now: Date,
): { groups: Map<string, TAppointmentWithSeats[]>; lapsedMoves: Set<string> } {
  const groups = new Map<string, TAppointmentWithSeats[]>();
  const lapsedMoves = new Set<string>();
  for (const row of rows) {
    const appointment = withLapsedMoveRestored(row, now);
    const key = listRowKeyOf(appointment);
    if (appointment !== row) lapsedMoves.add(key);
    const group = groups.get(key);
    if (group) group.push(appointment);
    else groups.set(key, [appointment]);
  }
  return { groups, lapsedMoves };
}

export function mapExpertAppointments(
  input: ExpertAppointmentsInput,
  now: Date = new Date(),
): AppointmentVM[] {
  const {
    appointments,
    scheduledTrials = [],
    unscheduledClasses = [],
    unscheduledWebinars = [],
    expertId,
    viewerUserId,
  } = input;

  const { groups, lapsedMoves } = groupListRows(appointments ?? [], now);

  const vms: AppointmentVM[] = [];
  for (const [key, children] of Array.from(groups.entries())) {
    if (key.startsWith("single-")) {
      vms.push(mapSingle(children[0], expertId, now, viewerUserId));
    } else {
      children.sort((a, b) => firstSlotTime(a) - firstSlotTime(b));
      vms.push(
        mapGroup(children, expertId, now, viewerUserId, lapsedMoves.has(key)),
      );
    }
  }

  vms.push(...scheduledTrials.map((t) => mapTrial(t, expertId, now)));
  vms.push(
    ...unscheduledClasses.map((c) => mapUnscheduledClass(c, expertId, now)),
  );
  vms.push(
    ...unscheduledWebinars.map((w) => mapUnscheduledWebinar(w, expertId, now)),
  );
  return vms;
}
