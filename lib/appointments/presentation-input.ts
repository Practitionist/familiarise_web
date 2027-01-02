/**
 * #1675 — the detail payload → `deriveBookingPresentation` input. One mapper
 * so the expert and learner pages hand the derivation the same facts;
 * Prisma-free (types only) so the client component can import it.
 */

import type { TAppointmentDetail } from "@/lib/data/appointment-detail";
import { pendingVoidVerdict } from "@/lib/booking/pending-void-verdict";
import {
  sessionsTotalOf,
  soldTermsOf,
  mentorshipEntitlement,
  type SoldTermsShape,
  type MentorshipEntitlement,
} from "@/lib/booking/entitlement";
import { isSponsoredPayment } from "./payment-display";
import { isSoldPlan } from "./mentorship-progress";
import { normalizeOccurrences, type TimedRow } from "./normalize";
import { seriesLedgerFrom } from "@/lib/booking/class-series";
import { soldClassSizeOf } from "@/lib/booking/class-sold";
import { isSessionOnTheMove } from "@/lib/appointments/open-move";
import { isReleasedForReschedule } from "@/utils/scheduling-engine/types";
import {
  requestHoldDeadline,
  type BookingPresentationInput,
  type PaymentInput,
} from "@/lib/dashboard/money-state";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";
import { moveSide } from "@/lib/appointments/move-side";

type Detail = TAppointmentDetail["appointment"];
type PaymentRow = Detail["payments"][number];

function toPaymentInput(
  p: PaymentRow | PaymentRow["childPayments"][number],
): PaymentInput {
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
    expiresAt: "expiresAt" in p ? p.expiresAt : null,
    capturedAt: "capturedAt" in p ? p.capturedAt : null,
    gatewayOrderMinted:
      "gatewayOrderMinted" in p ? p.gatewayOrderMinted : undefined,
  };
}

/** What the entitlement reads off a booking: the detail payload and a list row both carry it. */
export type EntitledBooking = {
  appointmentType: string;
  mentorship?:
    | (Omit<SoldTermsShape, "mentorshipPlan"> & {
        schedulingPeriodStartsAt?: Date | string | null;
        schedulingTimezone?: string | null;
        planEndsAt?: Date | string | null;
        mentorshipPlan?: SoldTermsShape["mentorshipPlan"] | null;
      })
    | null;
  occurrences: ReadonlyArray<
    TimedRow & {
      completionStatus: string | null;
      isTentative?: boolean | null;
      deletedAt?: Date | string | null;
    }
  >;
};

/**
 * A mentorship's frozen entitlement, or null when the read lacks the plan
 * shape. The header count, the next-cycle ALLOCATE arm and a row's
 * `sessionsToPlace` all read it.
 */
export function bookingEntitlement(
  a: EntitledBooking,
  now = new Date(),
): MentorshipEntitlement | null {
  const sub = a.mentorship;
  const plan = sub?.mentorshipPlan;
  if (
    a.appointmentType !== "MENTORSHIP" ||
    !sub ||
    !plan ||
    typeof plan.sessionsPerWeek !== "number" ||
    typeof plan.durationInMonths !== "number" ||
    typeof plan.totalSessions !== "number"
  ) {
    return null;
  }
  return mentorshipEntitlement({
    ...soldTermsOf({ ...sub, mentorshipPlan: plan }),
    occurrences: normalizeOccurrences(a.occurrences).map((o) => ({
      ...o,
      endsAt: o.endsAt ?? o.startsAt,
    })),
    schedulingPeriodStartsAt: sub.schedulingPeriodStartsAt ?? now,
    schedulingTimezone: sub.schedulingTimezone ?? "Asia/Kolkata",
    planEndsAt: sub.planEndsAt ?? null,
    now,
  });
}

/** Whether a mentorship has ended, and how many sessions can get a time now; empty for any other booking. */
export function planStandingOf(
  booking: EntitledBooking,
  now = new Date(),
): { planEnded?: boolean; sessionsToPlace?: number } {
  const entitlement = bookingEntitlement(booking, now);
  return entitlement
    ? {
        planEnded: now >= entitlement.planEndsAt,
        sessionsToPlace: entitlement.cycle.nextBatch,
      }
    : {};
}

type Money = bigint | number | string;
type Priced = { pricePaise: Money };
type Requested = {
  status: string;
  requestedAt?: Date | string | null;
  createdAt?: Date | string | null;
  bookingSource?: string | null;
};

/**
 * The lifecycle relations as any read carries them — the detail payload or
 * a payment-history row (lib/data/learner-payments.ts). Structural, so
 * each read passes its own select.
 */
export type LifecycleRows = {
  trial?:
    | (Requested & {
        mentorshipPlan?: {
          trialPricePaise: Money;
        } | null;
      })
    | null;
  consultation?: (Requested & { consultationPlan?: Priced | null }) | null;
  mentorship?:
    | (Requested & {
        /** #1766 — the frozen entitlement; a read without it falls back to the plan. */
        sessionsTotal?: number | null;
        sessionsRefunded?: number | null;
        mentorshipPlan?: (Priced & { totalSessions: number }) | null;
      })
    | null;
  webinar?: { status: string; webinarPlan?: Priced | null } | null;
  class?: { status: string; classPlan?: Priced | null } | null;
};

/** The lifecycle row and the enum family its status belongs to. */
export function lifecycleOf(
  a: LifecycleRows,
): BookingPresentationInput["request"] {
  if (a.trial) {
    return {
      status: a.trial.status,
      kind: "TRIAL",
      requestedAt: a.trial.requestedAt,
      bookedAt: a.trial.createdAt,
    };
  }
  const request = a.consultation ?? a.mentorship;
  if (request) {
    return {
      status: request.status,
      kind: a.consultation ? "CONSULTATION" : "MENTORSHIP",
      requestedAt: request.requestedAt,
      bookedAt: request.createdAt,
    };
  }
  const event = a.webinar ?? a.class;
  return event
    ? { status: event.status, kind: a.webinar ? "WEBINAR" : "CLASS" }
    : null;
}

/** How a consultation or mentorship began; null for a trial or an event seat. */
export function bookingSourceOf(a: LifecycleRows): string | null {
  return a.consultation?.bookingSource ?? a.mentorship?.bookingSource ?? null;
}

/**
 * When the unpaid hold releases: the soonest live pay link, else the trial's
 * due time, else a submitted request's answer window. A pay-first hold has
 * only its payment's own clock.
 */
export function holdDeadlineOf(args: {
  payments: ReadonlyArray<{
    paymentStatus: string;
    expiresAt?: Date | string | null;
  }>;
  trialDueAt?: Date | string | null;
  request: BookingPresentationInput["request"];
  source: string | null;
}): Date | null {
  const pending =
    args.payments
      .filter((p) => p.paymentStatus === "PENDING" && p.expiresAt)
      .map((p) => new Date(p.expiresAt!))
      .sort((x, y) => x.getTime() - y.getTime())[0] ?? null;
  if (pending) return pending;
  if (args.trialDueAt) return new Date(args.trialDueAt);
  return args.request?.status === "PENDING" && args.source !== "DIRECT_CHECKOUT"
    ? requestHoldDeadline(args.request.kind, args.request.requestedAt)
    : null;
}

export function planOf(a: LifecycleRows): BookingPresentationInput["plan"] {
  if (a.trial) {
    const p = a.trial.mentorshipPlan;
    return p
      ? {
          pricePaise: p.trialPricePaise ?? 0,
          currency: SETTLEMENT_CURRENCY,
          sessions: 1,
        }
      : null;
  }
  if (a.mentorship?.mentorshipPlan) {
    const p = a.mentorship.mentorshipPlan;
    return {
      pricePaise: p.pricePaise,
      currency: SETTLEMENT_CURRENCY,
      // #1766 — the entitlement frozen at purchase, not today's plan.
      sessions: sessionsTotalOf({
        sessionsTotal: a.mentorship.sessionsTotal ?? null,
        mentorshipPlan: p,
      }),
      sessionsRefunded: a.mentorship.sessionsRefunded ?? 0,
    };
  }
  const p =
    a.consultation?.consultationPlan ??
    a.webinar?.webinarPlan ??
    a.class?.classPlan;
  return p
    ? { pricePaise: p.pricePaise, currency: SETTLEMENT_CURRENCY, sessions: 1 }
    : null;
}

export function toPresentationInput(
  detail: TAppointmentDetail,
  args: {
    /** The viewer's user id — names their own co-pay rows. */
    viewerId: string | null;
    names: { payer: string; expert: string };
    sponsorOrgName: string | null;
  },
): BookingPresentationInput {
  const a = detail.appointment;
  const request = lifecycleOf(a);
  const payments = a.payments.map(toPaymentInput);
  const source = bookingSourceOf(a);
  const holdExpiresAt = holdDeadlineOf({
    payments: a.payments,
    trialDueAt: a.trial?.paymentDueAt,
    request,
    source,
  });
  const sponsored = a.payments.some(isSponsoredPayment);
  return {
    appointmentType: a.appointmentType,
    request,
    occurrences: normalizeOccurrences(a.occurrences),
    payments,
    refunds: a.payments.flatMap((p) => p.refunds),
    disputes: a.payments.flatMap((p) => p.disputes),
    childPayments: a.payments.flatMap((p) =>
      p.childPayments
        .filter((c) => c.userId === args.viewerId)
        .map(toPaymentInput),
    ),
    sponsorOrgName: sponsored ? args.sponsorOrgName : null,
    holdExpiresAt,
    history: a.statusHistory,
    parkedSessions: a.parkedSessions,
    source,
    reschedule: openReschedule(a, args.viewerId),
    seatStatus:
      a.webinar || a.class
        ? (a.participants.find(
            (p) => p.userId === args.viewerId && p.role === "LEARNER",
          )?.status ?? null)
        : null,
    plan: planOf(a),
    planSold: a.mentorship ? isSoldPlan(a.mentorship.status, [a]) : undefined,
    names: args.names,
    entitlement: entitlementSummary(bookingEntitlement(a)),
    series: classSeriesSummary(a),
  };
}

/** The open proposal with the original start it would move; null when none is open. */
function openReschedule(
  a: Detail,
  viewerId: string | null,
): BookingPresentationInput["reschedule"] {
  const open = a.rescheduleRequests[0];
  if (!open) return null;
  const original = normalizeOccurrences(a.occurrences).find(
    (o) => !o.deletedAt && isSessionOnTheMove(o, open),
  );
  return {
    by: moveSide(open.initiatorRole),
    // Unknown until the session loads; the page's own side decides meanwhile.
    mine: viewerId ? open.initiatedById === viewerId : undefined,
    proposedStartsAt: open.proposedTimes[0]?.startsAt ?? null,
    originalStartsAt: original?.startsAt ?? null,
    releasedFirst: !!original && isReleasedForReschedule(original),
    expiresAt: open.expiresAt,
  };
}

/** #1780 E-5 — a class's misses and exit right, from the detail's sessions. */
function classSeriesSummary(a: Detail): BookingPresentationInput["series"] {
  const N = soldClassSizeOf(
    a.participants,
    a.class?.classPlan?.totalSessions ?? 0,
  );
  if (!a.class || !N) return null;
  const ledger = seriesLedgerFrom({
    N,
    occurrences: normalizeOccurrences(a.occurrences)
      .filter((o) => !o.deletedAt && !o.isTentative)
      .map((o) => ({
        ordinal: o.ordinal,
        startsAt: new Date(o.startsAt),
        endsAt: new Date(o.endsAt),
        completionStatus: o.completionStatus,
        movedAt: o.movedAt ? new Date(o.movedAt) : null,
        hostCancelledAt: o.hostCancelledAt ? new Date(o.hostCancelledAt) : null,
        // #1569 — a voided session is a miss too.
        voidedAt: o.voidedAt ? new Date(o.voidedAt) : null,
        outcome: o.outcome,
        outcomeConfirmedAt: o.outcomeConfirmedAt
          ? new Date(o.outcomeConfirmedAt)
          : null,
      })),
    now: new Date(),
  });
  return {
    misses: ledger.misses,
    N,
    exitRight: ledger.exitRight,
    undelivered: ledger.remaining + ledger.neverScheduled,
    exitWait: pendingVoidVerdict(normalizeOccurrences(a.occurrences)),
  };
}

/**
 * The card's entitlement facts. "Not held" is what was never placed or
 * delivered: a placed session awaiting its outcome is not counted yet.
 */
export function entitlementSummary(
  e: MentorshipEntitlement | null,
  now = new Date(),
): BookingPresentationInput["entitlement"] {
  return e
    ? {
        remaining: e.remaining,
        nextBatch: e.cycle.nextBatch,
        weekHeld: e.cycle.filled > 0 || e.cycle.previousFilled > 0,
        notHeld: e.remaining,
        planEnded: now.getTime() >= e.planEndsAt.getTime(),
      }
    : null;
}

/** Who pays and who delivers, by name; the derivation swaps in "you" per viewer. */
export function presentationNames(
  detail: TAppointmentDetail,
  viewer: { role: "learner" | "expert"; name: string | null },
): { payer: string; expert: string } {
  const a = detail.appointment;
  const plan =
    a.consultation?.consultationPlan ??
    a.mentorship?.mentorshipPlan ??
    a.trial?.mentorshipPlan ??
    a.webinar?.webinarPlan ??
    a.class?.classPlan;
  const expert = plan?.expertProfile?.user?.name ?? "The expert";
  const requester =
    a.consultation?.requestedBy?.user?.name ??
    a.mentorship?.requestedBy?.user?.name ??
    a.trial?.learnerProfile?.user?.name ??
    null;
  // A group event has no single requester: the attendee viewing is the payer.
  const payer =
    requester ??
    (viewer.role === "learner" ? viewer.name : null) ??
    "The attendee";
  return { payer, expert };
}

/**
 * A learner whose seat on this webinar or class was given back, reaching the
 * page only through their old payment: they read "no longer registered", not
 * the event (the API refuses them the detail).
 */
export function viewerSeatReleased(
  detail: TAppointmentDetail,
  userId: string,
): boolean {
  const a = detail.appointment;
  if (!a.webinar && !a.class) return false;
  const live = a.participants.some((p) => p.userId === userId);
  const host = a.participants.some(
    (p) => p.userId === userId && p.role !== "LEARNER",
  );
  return !live && !host && a.payments.some((p) => p.userId === userId);
}
