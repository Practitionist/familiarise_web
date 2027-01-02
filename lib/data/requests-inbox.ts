/**
 * The ONE read behind the expert Requests inbox: the RSC page seeds
 * react-query with it, `/api/bookings/inbox` answers with it, and the Home
 * preview shows its first rows. Every row carries the input
 * `deriveBookingPresentation` (lib/dashboard/money-state.ts) reads, built the
 * way the payment history builds its own (lifecycleOf / planOf), so the inbox,
 * Home and the detail page cannot disagree about a booking.
 *
 * Sources per type: consultation requests in PENDING and
 * APPROVED_PENDING_PAYMENT, mentorship requests in PENDING (the needs-you
 * predicates), mentorships whose
 * live cycle is finished, trials in AWAITING_PAYMENT, and unpaid
 * direct checkouts still inside their pay window (listed, never counted).
 * Chips narrow the sources server-side. A time sort over one source pages in
 * SQL by the request clock; every other view pages a bounded window sorted
 * here, because bucket and money are derived, not stored, and rows from
 * several sources cannot be merged at the column's precision.
 *
 * Auth stays with the caller: the route checks the session against
 * `expertProfileId`, the page runs `requirePersonalProfileAccess`.
 */

import { UTC_ZONE } from "@/lib/time/viewer-zone";
import { withLapsedRequestRestored } from "@/lib/appointments/lapsed-move";
import prisma from "@/lib/prisma";
import type { Prisma } from "@prisma/client";
import { scopeToPlanHostWhere, type Scope } from "@/lib/api/scope/parse";
import { liveCheckoutHold } from "@/lib/booking/request-cohort";
import { liveReminderPayment } from "@/lib/booking/payment-reminder-eligibility";
import { mapLimit, poolLimit } from "@/lib/db/bounded";
import { MINIMUM_BOOKING_LEAD_TIME_MS } from "@/lib/payments/constants";
import { isPreMintIntent } from "@/lib/payments/pre-mint-intent";
import { lifecycleOf, planOf } from "@/lib/appointments/presentation-input";
import { isSponsoredPayment } from "@/lib/appointments/payment-display";
import {
  soldSessionMinutes,
  soldTermsOf,
  mentorshipEntitlement,
  mentorshipPlanEnd,
  type MentorshipEntitlement,
} from "@/lib/booking/entitlement";
import { bookedSessionMinutes } from "@/lib/appointments/occurrences";
import {
  APPOINTMENT_LIST_SELECT,
  PROFILE_WITH_USER_SELECT,
} from "@/lib/booking/list-selects";
import {
  deriveBookingPresentation,
  requestHoldDeadline,
  type BookingPresentationInput,
  type PaymentInput,
} from "@/lib/dashboard/money-state";
import {
  INBOX_DEFAULT_LIMIT,
  INBOX_RANKED_WINDOW,
  INBOX_TYPES,
  decodeInboxCursor,
  encodeInboxCursor,
  inboxBucketOf,
  isCursorSort,
  sortInboxRows,
  tentativeAtomsOf,
  toStampDate,
  type InboxBucket,
  type InboxChip,
  type InboxCursor,
  type InboxRowInput,
  type InboxSort,
  type InboxType,
  type RequestsInboxPayload,
} from "@/lib/dashboard/requests-inbox-state";
import {
  consultationRequestWhere,
  nextCycleMentorshipWhere,
  openMoveWhere,
  pendingConsultationWhere,
  pendingMentorshipWhere,
  mentorshipRequestWhere,
  trialRequestWhere,
} from "@/lib/data/needs-you";
import { BUYER_PAYMENT_DISPLAY_SELECT } from "@/lib/data/payments-select";
import { toPlain } from "@/lib/data/serialize";
import { withMovingSessionsGivenUp } from "@/lib/appointments/open-move";
import { moveSide } from "@/lib/appointments/move-side";
import { isReleasedForReschedule } from "@/utils/scheduling-engine/types";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";

export interface ReadRequestsInboxArgs {
  expertProfileId: string;
  /** Absent → personal (B2C), exactly as the list routes default. */
  orgScope?: Scope;
  type: InboxType;
  chip?: InboxChip;
  sort: InboxSort;
  page: number;
  /** Cursor sorts: the encoded last row of the previous page. */
  after?: string | null;
  /** Ranked sorts: open the page that holds this request. */
  focusId?: string | null;
  limit?: number;
  now?: Date;
}

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const SLOT_HOURS = 0.5;

/**
 * The wrapper as the inbox needs it: the list select plus the fields the
 * presentation reads (a payment's rail, clock and refunds; the EXPIRED edge).
 * Occurrences are bounded to non-tombstoned rows; RESCHEDULED rows stay
 * because the approve gate must tell them from a fresh hold (#1704 P1).
 */
const INBOX_APPOINTMENT_SELECT = {
  select: {
    ...APPOINTMENT_LIST_SELECT.select,
    occurrences: {
      ...APPOINTMENT_LIST_SELECT.select.occurrences,
      where: { deletedAt: null },
      select: {
        ...APPOINTMENT_LIST_SELECT.select.occurrences.select,
        deletedAt: true,
      },
    },
    deletedAt: true,
    // The order id is read only to say whether a gateway order ever existed.
    // A deleted order says nothing of what is owed or when.
    payments: {
      where: { deletedAt: null },
      select: {
        ...BUYER_PAYMENT_DISPLAY_SELECT,
        deletedAt: true,
        paymentIntent: true,
      },
    },
    organization: { select: { name: true } },
    // #1760 — the EXPIRED edge tells a lapsed pay link from an unanswered
    // request. added the second arm: an expert's withdraw-approval now
    // ends in CANCELLED rather than EXPIRED, so the `toStatus: "EXPIRED"` filter
    // alone would drop the edge that says WHO ended the booking. Added, not
    // substituted — the EXPIRED edge is still what proves a pay link lapsed, and
    // narrowing this select would silently un-prove it.
    statusHistory: {
      where: {
        OR: [
          { toStatus: "EXPIRED" as const },
          {
            toStatus: "CANCELLED" as const,
            reason: "WITHDRAWN_BY_EXPERT",
          },
        ],
      },
      select: { fromStatus: true, toStatus: true, reason: true },
    },
  },
};

const CONSULTATION_SELECT = {
  id: true,
  status: true,
  pendingPaymentUrl: true,
  requestedAt: true,
  bookingSource: true,
  requestNotes: true,
  consultationPlan: {
    select: {
      id: true,
      title: true,
      durationInHours: true,
      pricePaise: true,
      expertProfile: PROFILE_WITH_USER_SELECT,
    },
  },
  requestedBy: {
    select: {
      ...PROFILE_WITH_USER_SELECT.select,
      user: {
        select: { ...PROFILE_WITH_USER_SELECT.select.user.select, email: true },
      },
    },
  },
  appointment: INBOX_APPOINTMENT_SELECT,
} satisfies Prisma.ConsultationSelect;

const MENTORSHIP_SELECT = {
  id: true,
  status: true,
  pendingPaymentUrl: true,
  requestedAt: true,
  bookingSource: true,
  requestNotes: true,
  schedulingPeriodStartsAt: true,
  schedulingPeriodEndsAt: true,
  schedulingTimezone: true,
  planEndsAt: true,
  sessionsTotal: true,
  sessionsPerWeek: true,
  sessionMinutes: true,
  sessionsRefunded: true,
  mentorshipPlan: {
    select: {
      id: true,
      title: true,
      sessionsPerWeek: true,
      durationInMonths: true,
      sessionDurationInHours: true,
      totalSessions: true,
      pricePaise: true,
      expertProfile: PROFILE_WITH_USER_SELECT,
    },
  },
  requestedBy: CONSULTATION_SELECT.requestedBy,
  appointment: INBOX_APPOINTMENT_SELECT,
} satisfies Prisma.MentorshipSelect;

const TRIAL_SELECT = {
  id: true,
  status: true,
  notes: true,
  requestedAt: true,
  paymentDueAt: true,
  learnerProfile: PROFILE_WITH_USER_SELECT,
  mentorshipPlan: {
    select: {
      id: true,
      title: true,
      trialDurationMinutes: true,
      trialPricePaise: true,
      expertProfile: PROFILE_WITH_USER_SELECT,
    },
  },
  appointment: INBOX_APPOINTMENT_SELECT,
} satisfies Prisma.TrialSelect;

/** Where a page starts and which way it reads; every read is bounded by `take`. */
interface ReadWindow {
  dir: Prisma.SortOrder;
  after: InboxCursor | null;
  take: number;
}

/** `(requestedAt, id)` in one direction: a total order, so paging is stable. */
const orderOf = (dir: Prisma.SortOrder) => [{ requestedAt: dir }, { id: dir }];

/** Rows past the cursor row in the window's direction, by `(requestedAt, id)`. */
function keysetWhere(dir: Prisma.SortOrder, after: InboxCursor | null) {
  if (!after) return {};
  const past = <T>(key: T) => (dir === "asc" ? { gt: key } : { lt: key });
  return {
    OR: [
      { requestedAt: past(after.requestedAt) },
      { requestedAt: after.requestedAt, id: past(after.id) },
    ],
  };
}

type ReminderRequest = Omit<
  Parameters<typeof liveReminderPayment>[0],
  "appointment"
> & {
  appointment: {
    deletedAt: Date | null;
    payments: readonly {
      paymentStatus: string;
      createdAt: Date;
      expiresAt: Date | null;
      deletedAt: Date | null;
    }[];
  } | null;
};

/** The Remind rule on live rows only, as the detail page and the remind route read it. */
function liveInboxReminderExpiry(r: ReminderRequest, now: Date): Date | null {
  if (!r.appointment || r.appointment.deletedAt) return null;
  const payments = r.appointment.payments.filter((p) => !p.deletedAt);
  return (
    liveReminderPayment({ ...r, appointment: { payments } }, now)?.expiresAt ??
    null
  );
}

// Typed off the calls, not GetPayload: the read-path `$extends` hands money
// back as `number`, which GetPayload still spells `bigint`.
const findConsultations = (
  where: Prisma.ConsultationWhereInput,
  w: ReadWindow,
) =>
  prisma.consultation.findMany({
    // No `deletedAt`: a request is retired by `status` + `cancelledAt`, both
    // written by the transition that closed it. See the Consultation model.
    where: {
      AND: [where, keysetWhere(w.dir, w.after)],
    },
    select: CONSULTATION_SELECT,
    orderBy: orderOf(w.dir),
    take: w.take,
  });
const findMentorships = (where: Prisma.MentorshipWhereInput, w: ReadWindow) =>
  prisma.mentorship.findMany({
    where: {
      AND: [where, keysetWhere(w.dir, w.after)],
      deletedAt: null,
    },
    select: MENTORSHIP_SELECT,
    orderBy: orderOf(w.dir),
    take: w.take,
  });
const findTrials = (where: Prisma.TrialWhereInput, w: ReadWindow) =>
  prisma.trial.findMany({
    where: { AND: [where, keysetWhere(w.dir, w.after)] },
    select: TRIAL_SELECT,
    orderBy: orderOf(w.dir),
    take: w.take,
  });

type ConsultationRow = Awaited<ReturnType<typeof findConsultations>>[number];
type MentorshipRow = Awaited<ReturnType<typeof findMentorships>>[number];
type TrialRow = Awaited<ReturnType<typeof findTrials>>[number];
type AppointmentRow = NonNullable<ConsultationRow["appointment"]>;
type PaymentRow = AppointmentRow["payments"][number];

function toPaymentInput(p: PaymentRow): PaymentInput {
  return {
    id: p.id,
    paymentStatus: p.paymentStatus,
    paymentMethod: p.paymentMethod,
    paymentGateway: p.paymentGateway,
    receiptUrl: p.receiptUrl,
    consumerInvoice: p.consumerInvoice,
    legs: p.legs,
    refunds: p.refunds,
    refundOwedPaise: p.refundOwedPaise,
    amountPaise: p.amountPaise,
    taxAmountPaise: p.taxAmountPaise,
    currency: SETTLEMENT_CURRENCY,
    createdAt: p.createdAt,
    expiresAt: p.expiresAt,
    gatewayOrderMinted: !isPreMintIntent(p.paymentIntent),
  };
}

/** The soonest live pay-link clock on the wrapper, if one is minted. */
function pendingPayLinkDeadline(a: AppointmentRow | null): Date | null {
  return (
    (a?.payments ?? [])
      .filter((p) => p.paymentStatus === "PENDING" && p.expiresAt)
      .map((p) => new Date(p.expiresAt as Date))
      .sort((x, y) => x.getTime() - y.getTime())[0] ?? null
  );
}

/** An unpaid direct checkout's pay window; null for anything else. */
function checkoutHoldOf(
  row: { status: string; bookingSource: string | null },
  a: AppointmentRow | null,
): InboxRowInput["checkoutHold"] {
  if (row.status !== "PENDING" || row.bookingSource !== "DIRECT_CHECKOUT") {
    return null;
  }
  if ((a?.payments ?? []).some((p) => p.paymentStatus === "SUCCEEDED")) {
    return null;
  }
  const expiresAt = pendingPayLinkDeadline(a);
  return expiresAt ? { expiresAt } : null;
}

/**
 * A request must be answered by the sooner of its own clock and its first
 * requested start less the booking lead time; past that point the requested
 * time can no longer be confirmed, only re-timed or declined.
 */
function requestUrgency(
  status: string,
  clock: Date | null,
  slots: { startsAt: Date; isTentative: boolean; completionStatus: string }[],
  now: Date,
): { deadline: Date | null; requestedStartPassed: boolean } {
  const firstStart = slots
    .filter((s) => s.isTentative && s.completionStatus === "SCHEDULED")
    .map((s) => toStampDate(s.startsAt).getTime())
    .sort((a, b) => a - b)[0];
  if (status !== "PENDING" || firstStart === undefined) {
    return { deadline: clock, requestedStartPassed: false };
  }
  const latest = new Date(firstStart - MINIMUM_BOOKING_LEAD_TIME_MS);
  return {
    deadline: clock && clock < latest ? clock : latest,
    requestedStartPassed: latest <= now,
  };
}

/** The same rule as presentationNames: the requester pays, the plan's owner delivers. */
function namesOf(
  requester: { user: { name: string | null } } | null,
  expert: { user: { name: string | null } } | null,
): InboxRowInput["names"] {
  return {
    payer: requester?.user.name ?? "The attendee",
    expert: expert?.user.name ?? "The expert",
  };
}

function wrapperFacts(
  a: AppointmentRow | null,
  appointmentType: string,
  now: Date,
) {
  // The row's actions place or accept new times, so a session on the move counts as given up here.
  const slots = a ? withMovingSessionsGivenUp(a, now).occurrences : [];
  const move = a?.rescheduleRequests[0];
  return {
    appointmentType,
    occurrences: a?.occurrences ?? [],
    reschedule: move
      ? {
          by: moveSide(move.initiatorRole),
          proposedStartsAt: move.proposedTimes[0]?.startsAt ?? null,
          originalStartsAt:
            slots.find(isReleasedForReschedule)?.startsAt ?? null,
          // As stored: an earlier build released the session itself.
          releasedFirst: a?.occurrences.some(isReleasedForReschedule),
          expiresAt: move.expiresAt,
        }
      : null,
    payments: (a?.payments ?? []).map(toPaymentInput),
    refunds: (a?.payments ?? []).flatMap((p) => p.refunds),
    disputes: (a?.payments ?? []).flatMap((p) => p.disputes),
    // The expert is never the co-payer, so no child rows are theirs.
    childPayments: [] as PaymentInput[],
    sponsorOrgName: (a?.payments ?? []).some(isSponsoredPayment)
      ? (a?.organization?.name ?? null)
      : null,
    history: a?.statusHistory ?? [],
    slots: slots.map((s) => ({
      startsAt: s.startsAt,
      endsAt: s.endsAt,
      isTentative: s.isTentative,
      completionStatus: s.completionStatus,
    })),
    tentativeSlotCount: slots.filter((s) => s.isTentative).length,
    rescheduledSlotCount: slots.filter(isReleasedForReschedule).length,
    proposal: a?.rescheduleRequests[0]
      ? {
          ...a.rescheduleRequests[0],
          reason: a.rescheduleRequests[0].reason ?? null,
          preferredTimeOfDay:
            a.rescheduleRequests[0].preferredTimeOfDay ?? null,
          preferredDays: a.rescheduleRequests[0].preferredDays ?? null,
        }
      : null,
  };
}

const money = (v: bigint | number | null | undefined): number | null =>
  v === null || v === undefined ? null : Number(v);

function hrefsFor(
  expertProfileId: string,
  requestId: string,
  appointmentId: string | null,
  type: "consultation" | "mentorship" | null,
): InboxRowInput["hrefs"] {
  const cp = encodeURIComponent(expertProfileId);
  return {
    detail: appointmentId
      ? `/dashboard/expert/${cp}/appointments/${encodeURIComponent(appointmentId)}`
      : null,
    allocate: type
      ? `/dashboard/expert/${cp}/requests/${encodeURIComponent(requestId)}/allocate?type=${type}`
      : null,
  };
}

/** The last step every row takes: derive once, so bucket and words agree. */
function finish(row: Omit<InboxRowInput, "bucket">, now: Date): InboxRowInput {
  // Only the state and deadline are kept; InboxRow re-derives the words in the viewer's zone.
  const { bookingState, nextAction } = deriveBookingPresentation(
    row.presentation,
    "EXPERT",
    { now, viewerZone: UTC_ZONE },
  );
  // A paid plan's clock is capture + 48 h, not the request hold; an open
  // proposal's clock is its own expiry, after which the original time stays.
  const openProposal =
    row.proposal?.status === "PENDING_REVIEW" ? row.proposal : null;
  let timed = row;
  if (openProposal) {
    timed = {
      ...row,
      deadline: openProposal.expiresAt,
      requestedStartPassed: false,
    };
  } else if (nextAction.kind === "ALLOCATE" && nextAction.deadline) {
    timed = { ...row, deadline: nextAction.deadline };
  }
  const isStrandedReschedule =
    row.kind === "consultation" &&
    bookingState.state !== "REQUESTED" &&
    row.rescheduledSlotCount > 0 &&
    row.proposal === null;
  let bucket: InboxBucket = inboxBucketOf(
    timed,
    openProposal ? "REQUESTED" : bookingState.state,
    now,
    !openProposal && nextAction.kind === "ALLOCATE",
  );
  if (
    openProposal?.initiatorRole === "EXPERT" &&
    openProposal.proposedTimes.length > 0
  ) {
    bucket = "waiting-on-them";
  } else if (isStrandedReschedule) {
    bucket = "answer-today";
  }
  return { ...timed, bucket };
}

function consultationRow(
  stored: ConsultationRow,
  expertProfileId: string,
  now: Date,
): InboxRowInput {
  // A move past its deadline reads as the original until the sweep ends it.
  const c = withLapsedRequestRestored(stored, now);
  const request = lifecycleOf({ consultation: c });
  const facts = wrapperFacts(c.appointment, "CONSULTATION", now);
  const holdDeadline =
    c.status === "PENDING"
      ? requestHoldDeadline("CONSULTATION", c.requestedAt)
      : null;
  const clock = pendingPayLinkDeadline(c.appointment) ?? holdDeadline;
  const checkoutHold = checkoutHoldOf(c, c.appointment);
  const { deadline, requestedStartPassed } = checkoutHold
    ? { deadline: checkoutHold.expiresAt, requestedStartPassed: false }
    : requestUrgency(c.status, clock, facts.slots, now);
  const presentation: BookingPresentationInput = {
    ...facts,
    request,
    holdExpiresAt: clock,
    plan: planOf({ consultation: c }),
    names: namesOf(c.requestedBy, c.consultationPlan.expertProfile),
  };
  return finish(
    {
      id: c.id,
      kind: "consultation",
      appointmentId: c.appointment?.id ?? null,
      reminderExpiresAt: liveInboxReminderExpiry(c, now),
      planTitle: c.consultationPlan.title,
      requester: {
        name: c.requestedBy.user.name ?? "Learner",
        image: c.requestedBy.user.image ?? null,
      },
      requestedAt: c.requestedAt,
      deadline,
      amountPaise: money(c.consultationPlan.pricePaise),
      currency: SETTLEMENT_CURRENCY,
      presentation,
      names: presentation.names,
      hrefs: hrefsFor(
        expertProfileId,
        c.id,
        c.appointment?.id ?? null,
        "consultation",
      ),
      requestNotes: c.requestNotes,
      bookingSource: c.bookingSource,
      slots: facts.slots,
      requiredSlots: Math.max(
        1,
        Math.ceil(
          (bookedSessionMinutes(c.appointment?.occurrences ?? []) ??
            (c.consultationPlan.durationInHours || 1) * 60) /
            60 /
            SLOT_HOURS,
        ),
      ),
      tentativeSlotCount: facts.tentativeSlotCount,
      rescheduledSlotCount: facts.rescheduledSlotCount,
      proposal: facts.proposal,
      schedulingPeriod: null,
      schedulingTimezone: null,
      entitlement: null,
      trial: null,
      checkoutHold,
      requestedStartPassed,
    },
    now,
  );
}

/** The fields the entitlement needs; the slim next-cycle count reads only these. */
const ENTITLEMENT_SELECT = {
  id: true,
  requestedAt: true,
  sessionsTotal: true,
  sessionsPerWeek: true,
  sessionsRefunded: true,
  schedulingPeriodStartsAt: true,
  schedulingTimezone: true,
  planEndsAt: true,
  mentorshipPlan: {
    select: {
      sessionsPerWeek: true,
      durationInMonths: true,
      totalSessions: true,
    },
  },
  appointment: {
    select: {
      occurrences: {
        where: { deletedAt: null },
        select: {
          startsAt: true,
          endsAt: true,
          isTentative: true,
          completionStatus: true,
          deletedAt: true,
        },
      },
    },
  },
} satisfies Prisma.MentorshipSelect;

type EntitlementRow = Prisma.MentorshipGetPayload<{
  select: typeof ENTITLEMENT_SELECT;
}>;

function entitlementOf(
  s: EntitlementRow,
  now: Date,
): MentorshipEntitlement | null {
  const terms = soldTermsOf(s);
  if (terms.sessionsTotal <= 0 || !s.schedulingPeriodStartsAt) return null;
  return mentorshipEntitlement({
    ...terms,
    occurrences: (s.appointment?.occurrences ?? []).map((o) => ({
      startsAt: o.startsAt,
      endsAt: o.endsAt,
      completionStatus: o.completionStatus,
      isTentative: o.isTentative,
      deletedAt: o.deletedAt,
    })),
    schedulingPeriodStartsAt: s.schedulingPeriodStartsAt,
    schedulingTimezone: s.schedulingTimezone,
    planEndsAt: s.planEndsAt,
    now,
  });
}

function mentorshipRow(
  stored: MentorshipRow,
  expertProfileId: string,
  now: Date,
  kind: "mentorship" | "next-cycle",
): InboxRowInput {
  const s = withLapsedRequestRestored(stored, now);
  const request = lifecycleOf({ mentorship: s });
  const facts = wrapperFacts(s.appointment, "MENTORSHIP", now);
  const entitlement = entitlementOf(
    s.appointment
      ? { ...s, appointment: withMovingSessionsGivenUp(s.appointment, now) }
      : s,
    now,
  );
  const holdDeadline =
    s.status === "PENDING"
      ? requestHoldDeadline("MENTORSHIP", s.requestedAt)
      : null;
  // A next-cycle row's clock is the cycle window it must be placed in.
  const clock =
    kind === "next-cycle"
      ? (entitlement?.cycle.windowStart ?? null)
      : (pendingPayLinkDeadline(s.appointment) ?? holdDeadline);
  const checkoutHold =
    kind === "next-cycle" ? null : checkoutHoldOf(s, s.appointment);
  const { deadline, requestedStartPassed } = checkoutHold
    ? { deadline: checkoutHold.expiresAt, requestedStartPassed: false }
    : requestUrgency(s.status, clock, facts.slots, now);
  const presentation: BookingPresentationInput = {
    ...facts,
    request,
    holdExpiresAt: kind === "next-cycle" ? null : clock,
    plan: planOf({ mentorship: s }),
    names: namesOf(s.requestedBy, s.mentorshipPlan.expertProfile),
  };
  const slotsPerSession = Math.max(
    1,
    Math.ceil(soldSessionMinutes(s) / 60 / SLOT_HOURS),
  );
  // A reschedule replaces only the released rows; a fresh request places
  // the next cycle's batch (#1766); a plan that cannot say is disabled.
  const freshBatch = entitlement
    ? entitlement.cycle.nextBatch * slotsPerSession
    : null;
  const requiredSlots =
    facts.tentativeSlotCount > 0 ? tentativeAtomsOf(facts.slots) : freshBatch;
  return finish(
    {
      id: s.id,
      kind,
      appointmentId: s.appointment?.id ?? null,
      reminderExpiresAt: liveInboxReminderExpiry(s, now),
      planTitle: s.mentorshipPlan.title,
      requester: {
        name: s.requestedBy.user.name ?? "Learner",
        image: s.requestedBy.user.image ?? null,
      },
      requestedAt: s.requestedAt,
      deadline,
      amountPaise: money(s.mentorshipPlan.pricePaise),
      currency: SETTLEMENT_CURRENCY,
      presentation,
      names: presentation.names,
      hrefs: hrefsFor(
        expertProfileId,
        s.id,
        s.appointment?.id ?? null,
        "mentorship",
      ),
      requestNotes: s.requestNotes,
      bookingSource: s.bookingSource,
      slots: facts.slots,
      requiredSlots,
      tentativeSlotCount: facts.tentativeSlotCount,
      rescheduledSlotCount: facts.rescheduledSlotCount,
      proposal: facts.proposal,
      schedulingPeriod: {
        start: s.schedulingPeriodStartsAt,
        end: mentorshipPlanEnd(s),
      },
      schedulingTimezone: s.schedulingTimezone,
      entitlement,
      trial: null,
      checkoutHold,
      requestedStartPassed,
    },
    now,
  );
}

function trialRow(
  t: TrialRow,
  expertProfileId: string,
  now: Date,
): InboxRowInput {
  const request = lifecycleOf({ trial: t });
  const facts = wrapperFacts(t.appointment, "TRIAL", now);
  // A listed trial is a paid one awaiting payment; its pay link runs to paymentDueAt.
  const deadline =
    pendingPayLinkDeadline(t.appointment) ??
    (t.status === "AWAITING_PAYMENT" ? t.paymentDueAt : null);
  const presentation: BookingPresentationInput = {
    ...facts,
    request,
    holdExpiresAt: deadline,
    plan: planOf({ trial: t }),
    names: namesOf(t.learnerProfile, t.mentorshipPlan.expertProfile),
  };
  const price = money(t.mentorshipPlan.trialPricePaise);
  return finish(
    {
      id: t.id,
      kind: "trial",
      appointmentId: t.appointment?.id ?? null,
      reminderExpiresAt: null,
      planTitle: t.mentorshipPlan.title,
      requester: {
        name: t.learnerProfile.user.name ?? "Learner",
        image: t.learnerProfile.user.image ?? null,
      },
      requestedAt: t.requestedAt,
      deadline,
      amountPaise: price && price > 0 ? price : null,
      currency: SETTLEMENT_CURRENCY,
      presentation,
      names: presentation.names,
      hrefs: hrefsFor(expertProfileId, t.id, t.appointment?.id ?? null, null),
      requestNotes: t.notes,
      bookingSource: null,
      slots: facts.slots,
      requiredSlots: null,
      tentativeSlotCount: facts.tentativeSlotCount,
      rescheduledSlotCount: facts.rescheduledSlotCount,
      proposal: facts.proposal,
      schedulingPeriod: null,
      schedulingTimezone: null,
      entitlement: null,
      trial: {
        durationMinutes: t.mentorshipPlan.trialDurationMinutes,
        learnerUserId: t.learnerProfile.user.id,
      },
      checkoutHold: null,
      requestedStartPassed: false,
    },
    now,
  );
}

const PERSONAL: Scope = { kind: "personal" };

const CONSULTATION_HOLD_MS = 48 * HOUR_MS;
const MENTORSHIP_HOLD_MS = 30 * DAY_MS;

/**
 * "Answer today" server-side, the same rule the bucket applies: the hold has
 * under 24 h left, or the first requested time is within 24 h plus the lead;
 * an open move has under 24 h left and is not the expert's own proposal.
 */
function answerToday(holdMs: number, now: Date) {
  return {
    OR: [
      {
        NOT: { appointment: openMoveWhere(now) },
        ...requestDueToday(holdMs, now),
      },
      {
        appointment: {
          rescheduleRequests: {
            some: {
              status: "PENDING_REVIEW" as const,
              expiresAt: { gt: now, lt: new Date(now.getTime() + DAY_MS) },
              NOT: {
                initiatorRole: "EXPERT" as const,
                proposedTimes: { some: {} },
              },
            },
          },
        },
      },
    ],
  };
}

function requestDueToday(holdMs: number, now: Date) {
  return {
    OR: [
      { requestedAt: { lte: new Date(now.getTime() - (holdMs - DAY_MS)) } },
      {
        appointment: {
          occurrences: {
            some: {
              isTentative: true,
              completionStatus: "SCHEDULED" as const,
              deletedAt: null,
              startsAt: {
                lte: new Date(
                  now.getTime() + DAY_MS + MINIMUM_BOOKING_LEAD_TIME_MS,
                ),
              },
            },
          },
        },
      },
    ],
  };
}

/**
 * An APPROVED consultation an earlier build released for a move that ended
 * (declined or expired) after its original time was claimed by another booking:
 * its only occurrences are still `RESCHEDULED`, no live confirmed session exists, and
 * no `PENDING_REVIEW` proposal remains open. Surface it in the Requests inbox
 * so the expert can allocate a replacement slot.
 */
function strandedApprovedConsultationWhere(
  cp: string,
  scope: Scope,
): Prisma.ConsultationWhereInput {
  return {
    status: "APPROVED",
    consultationPlan: {
      expertProfileId: cp,
      ...scopeToPlanHostWhere(scope),
    },
    appointment: {
      occurrences: {
        some: { completionStatus: "RESCHEDULED", deletedAt: null },
        none: {
          completionStatus: {
            in: ["SCHEDULED", "COMPLETED", "UNVERIFIED"],
          },
          isTentative: false,
          deletedAt: null,
        },
      },
      rescheduleRequests: {
        none: { status: "PENDING_REVIEW" },
      },
    },
  };
}

/**
 * One list the inbox reads. `onTab` sources make up the tab label; a live
 * checkout hold is listed for context but never counted anywhere.
 */
interface InboxSource {
  onTab: boolean;
  count: () => Promise<number>;
  read: (w: ReadWindow) => Promise<InboxRowInput[]>;
}

function consultationSource(
  cp: string,
  where: Prisma.ConsultationWhereInput,
  now: Date,
  onTab = true,
): InboxSource {
  return {
    onTab,
    count: () => prisma.consultation.count({ where }),
    read: async (w) =>
      (await findConsultations(where, w)).map((c) =>
        consultationRow(c, cp, now),
      ),
  };
}

function mentorshipSource(
  cp: string,
  where: Prisma.MentorshipWhereInput,
  now: Date,
  onTab = true,
): InboxSource {
  return {
    onTab,
    count: () =>
      prisma.mentorship.count({ where: { ...where, deletedAt: null } }),
    read: async (w) =>
      (await findMentorships(where, w)).map((s) =>
        mentorshipRow(s, cp, now, "mentorship"),
      ),
  };
}

/** Candidates one next-cycle read pulls before the `remaining > 0` filter. */
const NEXT_CYCLE_BATCH = INBOX_RANKED_WINDOW;
/** The tab count reads at most this many candidates, in batches. */
const NEXT_CYCLE_COUNT_CAP = 10 * NEXT_CYCLE_BATCH;

/**
 * `remaining > 0` is derived (frozen entitlement minus delivered and held
 * sessions), so SQL cannot filter or count it. Both the read and the count
 * walk the candidates in keyset order and filter each batch: a page never
 * skips a survivor past a filtered batch, and the count is exact up to
 * NEXT_CYCLE_COUNT_CAP candidates.
 */
function nextCycleSource(cp: string, scope: Scope, now: Date): InboxSource {
  const where = nextCycleMentorshipWhere(cp, scope);
  return {
    onTab: true,
    count: async () => {
      let after: InboxCursor | null = null;
      let survivors = 0;
      for (
        let read = 0;
        read < NEXT_CYCLE_COUNT_CAP;
        read += NEXT_CYCLE_BATCH
      ) {
        const batch: EntitlementRow[] = await prisma.mentorship.findMany({
          where: {
            AND: [where, keysetWhere("asc", after)],
          },
          select: ENTITLEMENT_SELECT,
          orderBy: orderOf("asc"),
          take: NEXT_CYCLE_BATCH,
        });
        survivors += batch.filter(
          (s) => (entitlementOf(s, now)?.remaining ?? 0) > 0,
        ).length;
        const last = batch[batch.length - 1];
        if (batch.length < NEXT_CYCLE_BATCH || !last) break;
        after = { requestedAt: last.requestedAt, id: last.id };
      }
      return survivors;
    },
    read: async (w) => {
      const rows: InboxRowInput[] = [];
      let after = w.after;
      for (;;) {
        const batch = await findMentorships(where, {
          ...w,
          after,
          take: NEXT_CYCLE_BATCH,
        });
        rows.push(
          ...batch
            .map((s) => mentorshipRow(s, cp, now, "next-cycle"))
            .filter((row) => (row.entitlement?.remaining ?? 0) > 0),
        );
        const last = batch[batch.length - 1];
        if (batch.length < NEXT_CYCLE_BATCH || !last || rows.length >= w.take) {
          return rows;
        }
        after = { requestedAt: last.requestedAt, id: last.id };
      }
    },
  };
}

function trialSource(
  cp: string,
  where: Prisma.TrialWhereInput,
  now: Date,
): InboxSource {
  return {
    onTab: true,
    count: () => prisma.trial.count({ where }),
    read: async (w) =>
      (await findTrials(where, w)).map((t) => trialRow(t, cp, now)),
  };
}

type ChipKey = InboxChip | "all";

/** The sources a (type, chip) pair reads; a chip the tab lacks reads nothing. */
function planSources(
  cp: string,
  scope: Scope,
  type: InboxType,
  chip: InboxChip | undefined,
  now: Date,
): InboxSource[] {
  const key: ChipKey = chip ?? "all";
  if (type === "consultation") {
    const pending = pendingConsultationWhere(cp, scope, now);
    const stranded = consultationSource(
      cp,
      strandedApprovedConsultationWhere(cp, scope),
      now,
    );
    const awaiting = consultationSource(
      cp,
      consultationRequestWhere(cp, scope, "APPROVED_PENDING_PAYMENT"),
      now,
    );
    const byChip: Partial<Record<ChipKey, InboxSource[]>> = {
      all: [
        consultationSource(cp, pending, now),
        stranded,
        awaiting,
        consultationSource(
          cp,
          {
            AND: [
              consultationRequestWhere(cp, scope, "PENDING"),
              liveCheckoutHold(now),
            ],
          },
          now,
          false,
        ),
      ],
      "answer-today": [
        consultationSource(
          cp,
          { AND: [pending, answerToday(CONSULTATION_HOLD_MS, now)] },
          now,
        ),
        stranded,
      ],
      "awaiting-payment": [awaiting],
      declined: [
        consultationSource(
          cp,
          consultationRequestWhere(cp, scope, "REJECTED"),
          now,
        ),
      ],
    };
    return byChip[key] ?? [];
  }
  if (type === "mentorship") {
    // A plan is paid at checkout, so it is never awaiting payment.
    const pending = pendingMentorshipWhere(cp, scope, now);
    const nextCycle = nextCycleSource(cp, scope, now);
    const byChip: Partial<Record<ChipKey, InboxSource[]>> = {
      all: [
        mentorshipSource(cp, pending, now),
        nextCycle,
        mentorshipSource(
          cp,
          {
            AND: [
              mentorshipRequestWhere(cp, scope, "PENDING"),
              liveCheckoutHold(now),
            ],
          },
          now,
          false,
        ),
      ],
      "answer-today": [
        mentorshipSource(
          cp,
          { AND: [pending, answerToday(MENTORSHIP_HOLD_MS, now)] },
          now,
        ),
      ],
      "next-cycle": [nextCycle],
      declined: [
        mentorshipSource(
          cp,
          mentorshipRequestWhere(cp, scope, "REJECTED"),
          now,
        ),
      ],
    };
    return byChip[key] ?? [];
  }
  // A trial never waits on the expert: the only one listed is a paid trial awaiting payment.
  const trialStatuses: Partial<Record<ChipKey, "AWAITING_PAYMENT"[]>> = {
    all: ["AWAITING_PAYMENT"],
    "awaiting-payment": ["AWAITING_PAYMENT"],
  };
  const statuses = trialStatuses[key];
  return statuses
    ? [trialSource(cp, trialRequestWhere(cp, scope, statuses), now)]
    : [];
}

function bucketTotalsOf(rows: InboxRowInput[]): Record<InboxBucket, number> {
  const totals: Record<InboxBucket, number> = {
    "answer-today": 0,
    "this-week": 0,
    later: 0,
    "waiting-on-them": 0,
  };
  for (const row of rows) totals[row.bucket] += 1;
  return totals;
}

export async function readRequestsInbox(
  args: ReadRequestsInboxArgs,
): Promise<RequestsInboxPayload> {
  const now = args.now ?? new Date();
  const scope = args.orgScope ?? PERSONAL;
  const limit = args.limit ?? INBOX_DEFAULT_LIMIT;
  const cp = args.expertProfileId;
  const sources = planSources(cp, scope, args.type, args.chip, now);
  // One source pages in its own SQL order; several are merged in a window.
  const cursorPaged = isCursorSort(args.sort) && sources.length === 1;
  const dir: Prisma.SortOrder = args.sort === "new" ? "desc" : "asc";
  const window: ReadWindow = cursorPaged
    ? { dir, after: decodeInboxCursor(args.after), take: limit + 1 }
    : { dir, after: null, take: INBOX_RANKED_WINDOW };

  // Tab labels count each type's default view with the sources it lists; the
  // default view's total adds the uncounted holds. Every count and read runs
  // in ONE pool-bounded queue, so the inbox never exceeds poolLimit().
  const counts: Record<InboxType, number> = {
    consultation: 0,
    mentorship: 0,
    trial: 0,
  };
  let extra = 0;
  const listed: InboxRowInput[] = [];
  const tasks: (() => Promise<void>)[] = [
    ...INBOX_TYPES.flatMap((type) =>
      planSources(cp, scope, type, undefined, now)
        .filter((source) => source.onTab)
        .map((source) => async () => {
          // Await first: `+= await` reads the old total before the await.
          const n = await source.count();
          counts[type] += n;
        }),
    ),
    ...(args.chip ? sources : sources.filter((s) => !s.onTab)).map(
      (source) => async () => {
        const n = await source.count();
        extra += n;
      },
    ),
    ...sources.map((source) => async () => {
      listed.push(...(await source.read(window)));
    }),
  ];
  await mapLimit(tasks, poolLimit(), (run) => run());
  const total = args.chip ? extra : counts[args.type] + extra;

  if (cursorPaged) {
    // Already in the source's `(requestedAt, id)` SQL order.
    const rows = listed.slice(0, limit);
    const last = rows[rows.length - 1];
    return toPlain({
      rows,
      meta: {
        total,
        limit,
        counts,
        paging: "cursor",
        nextCursor:
          listed.length > limit && last ? encodeInboxCursor(last) : null,
        page: 1,
        windowSize: rows.length,
        bucketTotals: null,
      },
    });
  }

  // Ranked: each source's window is its oldest rows (the nearest their
  // clocks), or its newest for the newest-first sort.
  const ranked = sortInboxRows(listed, args.sort).slice(0, INBOX_RANKED_WINDOW);
  const pages = Math.max(1, Math.ceil(ranked.length / limit));
  const focusAt = args.focusId
    ? ranked.findIndex((row) => row.id === args.focusId)
    : -1;
  const page =
    focusAt >= 0
      ? Math.floor(focusAt / limit) + 1
      : Math.min(Math.max(1, args.page), pages);
  return toPlain({
    rows: ranked.slice((page - 1) * limit, page * limit),
    meta: {
      total,
      limit,
      counts,
      paging: "ranked",
      nextCursor: null,
      page,
      windowSize: ranked.length,
      bucketTotals: bucketTotalsOf(ranked),
    },
  });
}
