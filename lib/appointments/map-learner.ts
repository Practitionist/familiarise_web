/**
 * Learner mapper: TLearnerEventsResponse (the 5-type grouped union from
 * readLearnerEvents) → AppointmentVM[]. Mentorships and classes collapse
 * to ONE group row each; their per-session detail lives in vm.occurrences.
 */

import { withLapsedRequestRestored } from "@/lib/appointments/lapsed-move";
import type { TAppointment } from "@/types/appointment";
import type {
  TLearnerEventsResponse,
  TLearnerWebinar,
  TLearnerClass,
} from "@/types/learner-events";
import type {
  TConsultationWithPlan,
  TMentorshipWithPlan,
  TTrialWithPlan,
} from "@/hooks/useEvents";
import { deriveBucket } from "./bucket";
import { normalizeOccurrences } from "./normalize";
import {
  REJOIN_GRACE_MS,
  getAnchorTime,
  isDeadOccurrence,
  isDeliberateEnd,
  liveOccurrences,
  occurrencesOfAppointment,
} from "./occurrences";
import {
  isReleasedSeat,
  normalizeStatus,
  ownSeatStatusOf,
  ownSessionsSoldOf,
} from "./status";
import { bookingStatus } from "./booking-status";
import {
  bucketFactsOf,
  holdOpenFrom,
  listStatusFacts,
  planEndedOf,
  trialHoldFacts,
} from "./list-status-facts";
import { payablePaymentId } from "@/lib/payments/pay-link-href";
import { classSessionCount } from "./class-progress";
import { planProgressOf } from "./mentorship-progress";
import { planStandingOf } from "./presentation-input";
import { trialMeta } from "./trial-labels";
import {
  toDate,
  type AppointmentVM,
  type PersonVM,
  type OccurrenceLike,
} from "./view-model";

interface LearnerCollaboratorLike {
  expertProfile: {
    user: { id: string; name: string; image: string | null };
  } | null;
  role: string;
}

function person(
  user: { name?: string | null; image?: string | null } | null | undefined,
): PersonVM {
  return {
    name: user?.name ?? "Unknown Expert",
    image: user?.image ?? null,
  };
}

function collaborators(
  list: LearnerCollaboratorLike[] | undefined,
): AppointmentVM["collaborators"] {
  if (!Array.isArray(list)) return [];
  return list.map((c) => ({
    name: c.expertProfile?.user?.name ?? "Collaborator",
    image: c.expertProfile?.user?.image ?? null,
    role: c.role ?? "",
  }));
}

/**
 * Future/ongoing slots in the shape the existing learner action hook
 * (useEventActions) receives — mirrors utils/scheduleHelpers.getActualSlots:
 * keep slots whose end + rejoin grace window hasn't passed, sorted ascending.
 */
function actionableSlots(slots: OccurrenceLike[], now: Date): OccurrenceLike[] {
  return normalizeOccurrences(slots)
    .filter((slot) => {
      if (isDeadOccurrence(slot)) return false;
      if (isDeliberateEnd(slot.meeting)) return false;
      const end = slot.endsAt ? toDate(slot.endsAt) : toDate(slot.startsAt);
      const graceMs = slot.endsAt ? REJOIN_GRACE_MS : 0;
      return end.getTime() + graceMs >= now.getTime();
    })
    .sort(
      (a, b) => toDate(a.startsAt).getTime() - toDate(b.startsAt).getTime(),
    );
}

function mapConsultation(
  c: TConsultationWithPlan,
  now: Date,
  viewerId?: string | null,
): AppointmentVM {
  const occurrences = occurrencesOfAppointment(c.appointment);
  const status = normalizeStatus(c.status?.toString());
  const facts = listStatusFacts(c.appointment, occurrences, {
    side: "REQUESTER",
    userId: viewerId,
  });
  return {
    id: `consultation-${c.id}`,
    appointmentId: c.appointment?.id ?? null,
    kind: "CONSULTATION",
    title: c.consultationPlan.title,
    counterpart: person(c.consultationPlan.expertProfile?.user),
    expertProfileId: c.consultationPlan.expertProfile?.id ?? null,
    status,
    ...deriveBucket(
      {
        status,
        occurrences,
        ...bucketFactsOf(
          { kind: "CONSULTATION", source: c.bookingSource },
          facts,
          now,
        ),
      },
      "learner",
    ),
    nextAt: getAnchorTime(occurrences, now),
    occurrences,
    group: null,
    meta: null,
    organizationId: c.appointment?.organizationId ?? null,
    pendingPaymentUrl: c.pendingPaymentUrl ?? null,
    pendingPaymentId: payablePaymentId(c.appointment?.payments),
    bookingSource: c.bookingSource,
    ...facts,
    collaborators: [],
    collaboratorRole: null,
    raw: {
      appointment: (c.appointment ?? undefined) as TAppointment | undefined,
      rawOccurrences: actionableSlots(c.appointment?.occurrences ?? [], now),
      source: c,
    },
  };
}

function mapMentorship(
  s: TMentorshipWithPlan,
  now: Date,
  viewerId?: string | null,
): AppointmentVM {
  // one wrapper per mentorship, N occurrences.
  const target = s.appointment ?? undefined;
  const occurrences = occurrencesOfAppointment(target);
  const status = normalizeStatus(s.status?.toString());
  const facts = listStatusFacts(target, occurrences, {
    side: "REQUESTER",
    userId: viewerId,
  });
  return {
    id: `mentorship-${s.id}`,
    appointmentId: target?.id ?? null,
    kind: "MENTORSHIP",
    title: s.mentorshipPlan.title,
    counterpart: person(s.mentorshipPlan.expertProfile?.user),
    expertProfileId: s.mentorshipPlan.expertProfile?.id ?? null,
    status,
    ...deriveBucket(
      {
        status,
        occurrences,
        ...bucketFactsOf(
          {
            kind: "MENTORSHIP",
            source: s.bookingSource,
            plan: planStandingOf(
              {
                appointmentType: "MENTORSHIP",
                mentorship: s,
                occurrences: target?.occurrences ?? [],
              },
              now,
            ),
          },
          facts,
          now,
        ),
      },
      "learner",
    ),
    nextAt: getAnchorTime(occurrences, now),
    occurrences,
    group: planProgressOf({
      mentorship: s,
      status,
      appointments: [target],
      live: liveOccurrences(occurrences),
    }),
    meta: null,
    organizationId: target?.organizationId ?? null,
    pendingPaymentUrl: s.pendingPaymentUrl ?? null,
    pendingPaymentId: payablePaymentId(target?.payments),
    bookingSource: s.bookingSource,
    ...facts,
    planEnded: planEndedOf(s, now),
    collaborators: [],
    collaboratorRole: null,
    raw: {
      appointment: target as TAppointment | undefined,
      rawOccurrences: actionableSlots(target?.occurrences ?? [], now),
      groupAppointments: target ? [target as TAppointment] : [],
      source: s,
    },
  };
}

/**
 * A seat the learner gave back (left, removed or the event cancelled) lists
 * under Cancelled with its reason, with no link, Join or chat: the detail page
 * no longer admits a released seat.
 */
function withReleasedSeat(
  vm: AppointmentVM,
  eventStatus: string | null | undefined,
  appointment:
    | {
        id: string;
        participants?: ReadonlyArray<{
          status: string;
          releasedAt?: Date | string;
          removedBy?: "HOST" | "OTHER" | null;
        }>;
      }
    | null
    | undefined,
  zone?: string,
): AppointmentVM {
  const seat = appointment?.participants?.[0];
  if (!isReleasedSeat(seat?.status)) return vm;
  const line = bookingStatus(
    {
      kind: vm.kind,
      status: eventStatus,
      seatStatus: seat?.status,
      seatReleasedAt: seat?.releasedAt ?? null,
      seatRemovedBy: seat?.removedBy,
      history: vm.history,
      refundOnItsWay: vm.refundOnItsWay,
    },
    "LEARNER",
    { zone },
  ).line;
  return {
    ...vm,
    appointmentId: null,
    bucket: "cancelled",
    needsActionReason: null,
    // A released seat has no session ahead and one released line, wherever the row is drawn.
    nextAt: null,
    seatStatus: seat?.status,
    seatReleasedAt: seat?.releasedAt ?? null,
    seatRemovedBy: seat?.removedBy,
    meta: line,
    raw: { ...vm.raw, rawOccurrences: [] },
  };
}

function mapWebinar(
  w: TLearnerWebinar,
  now: Date,
  zone?: string,
): AppointmentVM {
  const occurrences = occurrencesOfAppointment(w.appointment);
  const status = normalizeStatus(w.status?.toString());
  const seatStatus = ownSeatStatusOf(w.appointment);
  const facts = listStatusFacts(w.appointment, occurrences);
  const vm: AppointmentVM = {
    id: `webinar-${w.id}`,
    appointmentId: w.appointment?.id ?? null,
    kind: "WEBINAR",
    title: w.webinarPlan.title,
    counterpart: person(w.webinarPlan.expertProfile?.user),
    expertProfileId: w.webinarPlan.expertProfile?.id ?? null,
    status,
    ...deriveBucket(
      {
        status,
        occurrences,
        ...bucketFactsOf({ kind: "WEBINAR", seatStatus }, facts, now),
      },
      "learner",
    ),
    nextAt: getAnchorTime(occurrences, now),
    occurrences,
    group: null,
    meta: null,
    organizationId: w.appointment?.organizationId ?? null,
    pendingPaymentUrl: null,
    seatStatus,
    ...facts,
    // The learner's own held order, so a seat they must pay has a Pay link.
    pendingPaymentId: payablePaymentId(w.appointment?.payments),
    collaborators: collaborators(w.webinarPlan.collaborators),
    collaboratorRole: null,
    raw: {
      appointment: (w.appointment ?? undefined) as TAppointment | undefined,
      rawOccurrences: actionableSlots(w.appointment?.occurrences ?? [], now),
      source: w,
    },
  };
  return withReleasedSeat(vm, w.status, w.appointment, zone);
}

function mapClass(c: TLearnerClass, now: Date, zone?: string): AppointmentVM {
  // #1554 — one wrapper per class, N occurrences.
  const target = c.appointment ?? undefined;
  const occurrences = occurrencesOfAppointment(target);
  const status = normalizeStatus(c.status?.toString());
  const seatStatus = ownSeatStatusOf(target);
  const facts = listStatusFacts(target, occurrences);
  const vm: AppointmentVM = {
    id: `class-${c.id}`,
    appointmentId: target?.id ?? null,
    kind: "CLASS",
    title: c.classPlan.title,
    counterpart: person(c.classPlan.expertProfile?.user),
    expertProfileId: c.classPlan.expertProfile?.id ?? null,
    status,
    ...deriveBucket(
      {
        status,
        occurrences,
        ...bucketFactsOf({ kind: "CLASS", seatStatus }, facts, now),
      },
      "learner",
    ),
    nextAt: getAnchorTime(occurrences, now),
    occurrences,
    group: classSessionCount(
      ownSessionsSoldOf(target),
      target?.occurrences ?? [],
      liveOccurrences(occurrences),
      now,
    ),
    meta: null,
    organizationId: target?.organizationId ?? null,
    pendingPaymentUrl: null,
    seatStatus,
    ...facts,
    // The learner's own held order, so a seat they must pay has a Pay link.
    pendingPaymentId: payablePaymentId(target?.payments),
    collaborators: collaborators(c.classPlan.collaborators),
    collaboratorRole: null,
    raw: {
      appointment: target as unknown as TAppointment | undefined,
      rawOccurrences: actionableSlots(target?.occurrences ?? [], now),
      groupAppointments: target ? [target as unknown as TAppointment] : [],
      source: c,
    },
  };
  return withReleasedSeat(vm, c.status, target, zone);
}

function mapTrial(t: TTrialWithPlan, now: Date): AppointmentVM {
  const occurrences = occurrencesOfAppointment(t.appointment);
  const status = normalizeStatus(t.status);
  const hold = trialHoldFacts(t);
  const holdOpen = holdOpenFrom(hold, now);
  return {
    id: `trial-${t.id}`,
    trialId: t.id,
    appointmentId: t.appointment?.id ?? null,
    kind: "TRIAL",
    title: t.mentorshipPlan.title,
    counterpart: person(t.mentorshipPlan.expertProfile?.user),
    expertProfileId: t.mentorshipPlan.expertProfile?.id ?? null,
    status,
    ...deriveBucket(
      { status, occurrences, ...bucketFactsOf({ kind: "TRIAL" }, hold, now) },
      "learner",
    ),
    ...hold,
    nextAt: getAnchorTime(occurrences, now),
    occurrences,
    group: null,
    meta: trialMeta(
      t.mentorshipPlan.trialPricePaise,
      t.mentorshipPlan.trialDurationMinutes,
    ),
    organizationId: t.appointment?.organizationId ?? null,
    // Paid trials carry a live pay-link while AWAITING_PAYMENT; fall back to
    // the branded trial checkout route when no hosted URL was stored.
    // Only while the window is open: the checkout refuses a lapsed trial.
    pendingPaymentUrl:
      holdOpen === false
        ? null
        : (t.pendingPaymentUrl ??
          (status === "AWAITING_PAYMENT"
            ? `/checkout/plans/trial/${t.id}`
            : null)),
    pendingPaymentId: payablePaymentId(
      (t.appointment as { payments?: unknown } | null)?.payments as Parameters<
        typeof payablePaymentId
      >[0],
    ),
    collaborators: [],
    collaboratorRole: null,
    raw: {
      appointment: (t.appointment ?? undefined) as TAppointment | undefined,
      rawOccurrences: actionableSlots(t.appointment?.occurrences ?? [], now),
      source: t,
    },
  };
}

export function mapLearnerEvents(
  data: TLearnerEventsResponse | undefined,
  now: Date = new Date(),
  /** The viewer's profile zone, for the dates in a released seat's reason line. */
  zone?: string,
  /** The signed-in user, so an open move is filed by who answers it. */
  viewerId?: string | null,
): AppointmentVM[] {
  if (!data) return [];
  return [
    ...(data.consultations ?? []).map((c) =>
      mapConsultation(withLapsedRequestRestored(c, now), now, viewerId),
    ),
    ...(data.mentorships ?? []).map((s) =>
      mapMentorship(withLapsedRequestRestored(s, now), now, viewerId),
    ),
    ...(data.webinars ?? []).map((w) => mapWebinar(w, now, zone)),
    ...(data.classes ?? []).map((c) => mapClass(c, now, zone)),
    ...(data.trials ?? []).map((t) => mapTrial(t, now)),
  ];
}
