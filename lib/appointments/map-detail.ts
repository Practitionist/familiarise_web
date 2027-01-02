/**
 * Detail-payload mapper: readAppointmentDetail's { appointment }
 * → one AppointmentVM so the detail page reuses
 * the shared timeline/badge/action machinery. Role decides the counterpart:
 * learners see the expert; experts see the learner (or the plan
 * host for group events).
 */

import type {
  TAppointmentDetail,
  TDetailAppointment,
} from "@/lib/data/appointment-detail";
import type { TAppointment } from "@/types/appointment";
import { bookingEntitlement, planStandingOf } from "./presentation-input";
import { placeableNow } from "@/lib/booking/entitlement";
import { deriveBucket } from "./bucket";
import {
  classProgress,
  classSessionCount,
  classTakesSessions,
} from "./class-progress";
import { normalizeOccurrences } from "./normalize";
import {
  REJOIN_GRACE_MS,
  getAnchorTime,
  isDeadOccurrence,
  isDeliberateEnd,
  liveOccurrences,
  occurrencesOfAppointment,
} from "./occurrences";
import { normalizeStatus } from "./status";
import { planProgressOf } from "./mentorship-progress";
import { trialMeta } from "./trial-labels";
import { payablePaymentId } from "@/lib/payments/pay-link-href";
import {
  bucketFactsOf,
  listStatusFacts,
  paymentsLapsed,
  planEndedOf,
  trialHoldFacts,
} from "./list-status-facts";
import {
  sortOccurrences,
  toDate,
  type AppointmentVM,
  type PersonVM,
  type OccurrenceLike,
} from "./view-model";

type Role = "learner" | "expert";

function person(
  user: { name?: string | null; image?: string | null } | null | undefined,
  fallback: string,
): PersonVM {
  return { name: user?.name ?? fallback, image: user?.image ?? null };
}

function eventOf(appointment: TDetailAppointment): {
  title: string;
  status: string;
  expert: PersonVM;
  expertProfileId: string | null;
  learner: PersonVM | null;
  pendingPaymentUrl: string | null;
  collaborators: AppointmentVM["collaborators"];
} {
  const consultation = appointment.consultation;
  const mentorship = appointment.mentorship;
  const webinar = appointment.webinar;
  const cls = appointment.class;
  const trial = appointment.trial;

  if (trial) {
    return {
      title: trial.mentorshipPlan?.title ?? "Trial",
      status: normalizeStatus(trial.status?.toString()),
      expert: person(
        trial.mentorshipPlan?.expertProfile?.user,
        "Unknown Expert",
      ),
      expertProfileId: trial.mentorshipPlan?.expertProfile?.id ?? null,
      learner: person(trial.learnerProfile?.user, "Unknown User"),
      pendingPaymentUrl: null,
      collaborators: [],
    };
  }
  if (consultation) {
    return {
      title: consultation.consultationPlan?.title ?? "Consultation",
      status: normalizeStatus(consultation.status?.toString()),
      expert: person(
        consultation.consultationPlan?.expertProfile?.user,
        "Unknown Expert",
      ),
      expertProfileId: consultation.consultationPlan?.expertProfile?.id ?? null,
      learner: person(consultation.requestedBy?.user, "Unknown User"),
      pendingPaymentUrl: consultation.pendingPaymentUrl ?? null,
      collaborators: [],
    };
  }
  if (mentorship) {
    return {
      title: mentorship.mentorshipPlan?.title ?? "Mentorship",
      status: normalizeStatus(mentorship.status?.toString()),
      expert: person(
        mentorship.mentorshipPlan?.expertProfile?.user,
        "Unknown Expert",
      ),
      expertProfileId: mentorship.mentorshipPlan?.expertProfile?.id ?? null,
      learner: person(mentorship.requestedBy?.user, "Unknown User"),
      pendingPaymentUrl: mentorship.pendingPaymentUrl ?? null,
      collaborators: [],
    };
  }
  const plan = webinar?.webinarPlan ?? cls?.classPlan;
  return {
    title: plan?.title ?? (webinar ? "Webinar" : "Class"),
    status: normalizeStatus((webinar?.status ?? cls?.status)?.toString()),
    expert: person(plan?.expertProfile?.user, "Unknown Expert"),
    expertProfileId: plan?.expertProfile?.id ?? plan?.expertProfileId ?? null,
    learner: null,
    pendingPaymentUrl: null,
    collaborators: (plan?.collaborators ?? []).map((c) => ({
      name: c.expertProfile?.user?.name ?? "Collaborator",
      image: c.expertProfile?.user?.image ?? null,
      role: c.role ?? "",
    })),
  };
}

export function mapAppointmentDetail(
  /** `rosterVisible` from `scopeAppointmentDetail`: every attendee's seat was sent. */
  detail: TAppointmentDetail & { rosterVisible?: boolean },
  role: Role,
  now: Date = new Date(),
  viewerExpertId?: string,
  /** The signed-in user: their own seat is the only one a learner's view reads. */
  viewerUserId?: string | null,
): { vm: AppointmentVM } {
  const { appointment } = detail;
  const facts = eventOf(appointment);
  // #1554 — one wrapper per purchase: the programme IS its occurrence rows.
  const all = [appointment];
  const occurrences = sortOccurrences(occurrencesOfAppointment(appointment));

  const isGroup =
    appointment.appointmentType === "MENTORSHIP" ||
    appointment.appointmentType === "CLASS";
  // Progress counts live rows, by the same rules as the list rows.
  const live = liveOccurrences(occurrences);
  const entitlement = bookingEntitlement(appointment, now);
  const mentorshipGroup =
    appointment.appointmentType === "MENTORSHIP"
      ? planProgressOf({
          mentorship: appointment.mentorship,
          status: facts.status,
          appointments: all,
          live,
        })
      : null;

  // A host's class that can still take sessions counts against its plan. A
  // learner's counts the sessions their seat was sold, below.
  const liveSeats = appointment.participants.filter(
    (p) => p.role === "LEARNER",
  ).length;
  const classPlanSessions =
    role === "expert" &&
    detail.rosterVisible !== false &&
    classTakesSessions(appointment.class, liveSeats, now)
      ? appointment.class?.classPlan?.totalSessions
      : undefined;
  const classPlan =
    classPlanSessions === undefined
      ? null
      : classProgress(occurrences, classPlanSessions);

  const isCollaboratorViewer =
    role === "expert" &&
    Boolean(
      viewerExpertId &&
      facts.expertProfileId &&
      facts.expertProfileId !== viewerExpertId,
    );

  const counterpart =
    role === "learner"
      ? facts.expert
      : (facts.learner ??
        (isCollaboratorViewer
          ? facts.expert
          : {
              name:
                appointment.appointmentType === "WEBINAR"
                  ? "Registered attendees"
                  : "Enrolled learners",
              image: facts.expert.image,
              audience: true,
            }));

  const rawOccurrences: OccurrenceLike[] = all
    .flatMap((a) =>
      normalizeOccurrences(a.occurrences).map(
        (slot) => ({ ...slot }) as OccurrenceLike,
      ),
    )
    .filter((slot) => {
      if (isDeadOccurrence(slot)) return false;
      if (isDeliberateEnd(slot.meeting)) return false;
      const end = toDate(slot.endsAt ?? slot.startsAt);
      const graceMs = slot.endsAt ? REJOIN_GRACE_MS : 0;
      return end.getTime() + graceMs >= now.getTime();
    })
    .sort(
      (a, b) => toDate(a.startsAt).getTime() - toDate(b.startsAt).getTime(),
    );

  // The viewer's own seat only: a scoped roster holds just theirs, a whole one (plan
  // manager, presenter, staff) is matched by user id, and with no id there is none.
  const group = !!appointment.webinar || !!appointment.class;
  const ownSeat =
    role === "learner" && group
      ? appointment.participants.find(
          (p) =>
            p.role === "LEARNER" &&
            (detail.rosterVisible ? p.userId === viewerUserId : true),
        )
      : undefined;
  // A class counts by session number: a learner's own, else the class's.
  const counted = classSessionCount(
    ownSeat?.sessionsSold,
    appointment.occurrences,
    live,
    now,
  );
  // The list's own facts and input, so the page files the booking in the list's tab.
  const moveFacts = listStatusFacts(appointment, occurrences, {
    side: role === "learner" ? "REQUESTER" : "EXPERT",
  });
  const holdFacts = appointment.trial
    ? trialHoldFacts({
        paymentDueAt: appointment.trial.paymentDueAt,
        appointment,
      })
    : moveFacts;
  const bucketInput = bucketFactsOf(
    {
      kind: appointment.trial ? "TRIAL" : appointment.appointmentType,
      source:
        appointment.consultation?.bookingSource ??
        appointment.mentorship?.bookingSource ??
        null,
      seatStatus: ownSeat?.status ?? null,
      plan: planStandingOf(appointment, now),
    },
    holdFacts,
    now,
  );
  const pendingDeadline = appointment.payments
    .filter((p) => p.paymentStatus === "PENDING" && p.expiresAt)
    .map((p) => toDate(p.expiresAt!))
    .sort((a, b) => a.getTime() - b.getTime())[0];

  const vm: AppointmentVM = {
    id: `appointment-${appointment.id}`,
    appointmentId: appointment.id,
    kind: appointment.appointmentType as AppointmentVM["kind"],
    title: facts.title,
    counterpart,
    expertProfileId: facts.expertProfileId,
    expertProfileIsPublic: detail.expertProfileIsPublic,
    status: facts.status,
    ...deriveBucket(
      { status: facts.status, occurrences, ...bucketInput },
      role,
    ),
    nextAt: getAnchorTime(occurrences, now),
    occurrences,
    group: isGroup
      ? (mentorshipGroup ??
        (classPlan
          ? {
              total: classPlan.total,
              completed: counted.completed,
              scheduled: classPlan.scheduled,
            }
          : counted))
      : null,
    meta: appointment.trial
      ? trialMeta(
          appointment.trial.mentorshipPlan?.trialPricePaise ?? null,
          appointment.trial.mentorshipPlan?.trialDurationMinutes ?? null,
        )
      : null,
    organizationId: appointment.organizationId ?? null,
    pendingPaymentUrl: facts.pendingPaymentUrl,
    trialId: appointment.trial?.id ?? null,
    seatStatus: ownSeat?.status ?? null,
    paid: appointment.payments.some((p) => p.paymentStatus === "SUCCEEDED"),
    refunded: moveFacts.refunded,
    payDeadline: pendingDeadline ?? null,
    payLapsed: paymentsLapsed(appointment.payments),
    parkedSessions: holdFacts.parkedSessions,
    reschedule: moveFacts.reschedule,
    planEnded: planEndedOf(appointment.mentorship, now),
    sessionsToPlace: entitlement ? placeableNow(entitlement) : undefined,
    bookingSource:
      appointment.consultation?.bookingSource ??
      appointment.mentorship?.bookingSource ??
      null,
    // A seat's held order is the learner's own; a host never pays one.
    pendingPaymentId:
      !appointment.trial && (role === "learner" || !group)
        ? payablePaymentId(appointment.payments)
        : null,
    collaborators: facts.collaborators,
    collaboratorRole: null,
    raw: {
      appointment: appointment as unknown as TAppointment,
      rawOccurrences,
      groupAppointments: all as unknown as TAppointment[],
      source: detail,
      // The read sends live seats only; the host's and co-hosts' rows are not buyers.
      liveSeats: group
        ? appointment.participants.filter((p) => p.role === "LEARNER").length
        : undefined,
    },
  };

  return { vm };
}
