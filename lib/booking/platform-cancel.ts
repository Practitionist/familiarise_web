/**
 * A platform operator (STAFF or ADMIN) who is not a party to a booking cancels
 * it only through the audited door at `/api/staff/appointments/[id]/cancel`.
 * The door grants the participant cancel route one request object; that route,
 * the request reject routes and the trial routes refuse an ungranted one.
 */

import { NextResponse } from "next/server";

import prisma, { type Tx } from "@/lib/prisma";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import {
  resolveBookingRefundContext,
  type BookingRefundContext,
} from "@/lib/booking/cancellation-scope";
import { isFreeCreditIntent } from "@/lib/payments/funding-rail";
import { quoteBookingRefund } from "@/lib/payments/operations/cancellation-policy";
import {
  type MemberReturn,
  planPricing,
} from "@/lib/payments/billing/plan-payers-read";
import { creditStillUsedPaise } from "@/lib/payments/operations/credit-plan-return";
import {
  classSeriesLedgers,
  quoteWholeEventRefunds,
} from "@/lib/payments/operations/event-refunds";
import {
  chargeOn,
  readBookingCommittedRefunds,
  refundCharges,
} from "@/lib/backoffice/session-refund-charges";
import type { RefundCharge } from "@/lib/support/money-policy";

const grants = new WeakMap<Request, { opsActionId: string }>();

export function grantPlatformCancel(request: Request, opsActionId: string) {
  grants.set(request, { opsActionId });
}

export function platformCancelGrant(
  request: Request,
): { opsActionId: string } | null {
  return grants.get(request) ?? null;
}

/** The host a too-few-seats cancel acts for; the event's own rule cancels it, so no strike is recorded. */
type TooFewSeatsGrant = { hostUserId: string; expertProfileId: string };

const tooFewSeatsGrants = new WeakMap<Request, TooFewSeatsGrant>();

/** The scheduled job's one-request grant; a request from outside can never hold one. */
export function grantTooFewSeatsCancel(
  request: Request,
  grant: TooFewSeatsGrant,
) {
  tooFewSeatsGrants.set(request, grant);
}

export function tooFewSeatsGrant(request: Request): TooFewSeatsGrant | null {
  return tooFewSeatsGrants.get(request) ?? null;
}

/**
 * The 403 the participant cancel, request status and trial routes answer a
 * privileged caller who is not a party and whose request carries no grant.
 */
export function platformCancelDoorRefusal(
  request: Request,
  caller: { privileged: boolean; party: boolean },
): NextResponse | null {
  if (!caller.privileged || caller.party || platformCancelGrant(request)) {
    return null;
  }
  return NextResponse.json(
    {
      error:
        "Only the learner or the expert can do this here. Operators act on bookings from the back office, so any refund is audited.",
      code: "PLATFORM_CANCEL_DOOR_REQUIRED",
    },
    { status: 403 },
  );
}

/** What the operator confirmed on a 1:1 booking's cancel; the cancel route refuses a figure that is wrong. */
interface ConfirmedQuote {
  expectedRefundPaise: number;
}

/** Whether a cancel gives a 1:1's credit back whole, by the quote the cancel route makes for an operator. */
function creditComesBackWhole(
  ctx: BookingRefundContext,
  paid: NonNullable<BookingRefundContext["paidPayment"]>,
  isMentorship: boolean,
): boolean {
  if (paid.amountPaise !== 0 || !isFreeCreditIntent(paid.paymentIntent))
    return false;
  return quoteBookingRefund({
    ...ctx,
    nowMs: ctx.quotedAtMs,
    unsettledVoid: ctx.unsettledVoidIds.length > 0,
    isMentorship,
    isExpertInitiated: true,
    isFreeCreditFunded: true,
    grossPaise: paid.amountPaise,
    refundablePaise: paid.refundablePaise,
  }).creditRestoresInFull;
}

/** What the cancel gives back, per payment: money, or the referral credit a seat or call paid in credit gets back. */
async function cancelReturns(
  appointmentId: string,
  confirmed: ConfirmedQuote,
): Promise<{ paymentId: string; newPaise: number }[]> {
  const appointment = await prisma.appointment.findUnique({
    where: { id: appointmentId },
    select: {
      consultationId: true,
      mentorshipId: true,
      webinarId: true,
      classId: true,
    },
  });
  if (!appointment)
    throw new OpsRefusal("NOT_FOUND", "Appointment not found.", 404);
  const { webinarId, classId } = appointment;
  const eventId = classId ?? webinarId;
  if (eventId) {
    // The dialog's own quote: each live seat's undelivered share, never what it paid.
    const { owedSeats } = await quoteWholeEventRefunds(
      classId ? "class" : "webinar",
      eventId,
      classId ? await classSeriesLedgers(classId) : null,
    );
    return Promise.all(
      owedSeats.map(async ({ paymentId, amountPaise }) => ({
        paymentId,
        newPaise:
          amountPaise ?? (await creditStillUsedPaise(prisma, paymentId)),
      })),
    );
  }
  const ctx = await resolveBookingRefundContext({
    appointmentId,
    consultationId: appointment.consultationId,
    mentorshipId: appointment.mentorshipId,
  });
  const { paidPayment } = ctx;
  if (!paidPayment) return [];
  const inCredit = creditComesBackWhole(
    ctx,
    paidPayment,
    appointment.mentorshipId !== null,
  );
  return [
    {
      paymentId: paidPayment.id,
      newPaise: inCredit
        ? await creditStillUsedPaise(prisma, paidPayment.id)
        : confirmed.expectedRefundPaise,
    },
  ];
}

/** What a platform cancel gives back, per payment, beside what is already committed on each. */
export async function platformCancelCharges(
  appointmentId: string,
  confirmed: ConfirmedQuote,
): Promise<RefundCharge[]> {
  const returns = await cancelReturns(appointmentId, confirmed);
  if (returns.length === 0) return [];
  // The cancel pays what was still due back on the booking, so only what it leaves unpaid is added.
  // Read after the returns: a refund that settles between the two then counts twice, never not at all.
  const committed = await prisma.$transaction((tx) =>
    readBookingCommittedRefunds(tx, appointmentId),
  );
  const charges: RefundCharge[] = [];
  for (const { paymentId, newPaise } of returns) {
    const on = committed.get(paymentId);
    if (!on) charges.push({ paymentId, newPaise, priorPaise: 0 });
    else if (!on.hasPaidCharges) {
      charges.push(chargeOn(paymentId, on, newPaise, "all"));
    } else {
      charges.push(
        ...(await prisma.$transaction(async (tx) =>
          refundCharges(
            tx,
            { paymentId, newPaise, pays: "all" },
            { on, member: await planMembersPart(tx, paymentId) },
          ),
        )),
      );
    }
  }
  return charges;
}

/** What our cancel of a running mentorship gives its members back for the sessions past the limit it leaves unheld; none on any other booking. */
async function planMembersPart(
  tx: Tx,
  paymentId: string,
): Promise<MemberReturn[]> {
  const payment = await tx.payment.findUniqueOrThrow({
    where: { id: paymentId },
    select: { id: true, amountPaise: true, organizationId: true },
  });
  const pricing = await planPricing(tx, payment);
  return pricing.memberReturns((await pricing.atClose()).memberParts);
}
