/**
 * A platform operator (STAFF or ADMIN) who is not a party to a booking cancels
 * it only through the audited door at `/api/staff/appointments/[id]/cancel`.
 * The door grants the participant cancel route one request object; that route,
 * the request reject routes and the trial routes refuse an ungranted one.
 */

import { NextResponse } from "next/server";

import prisma from "@/lib/prisma";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import { resolveBookingRefundContext } from "@/lib/booking/cancellation-scope";
import {
  REFUNDABLE_BALANCE_SELECT,
  refundableBalancePaise,
} from "@/lib/payments/refundable-balance";
import {
  chargeOn,
  readBookingCommittedRefunds,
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

/**
 * What a platform cancel would refund, per payment: a 1:1 booking refunds the
 * quote the operator confirmed; a webinar or class refunds every live seat, so
 * each payment is priced at its whole refundable balance.
 */
export async function platformCancelCharges(
  appointmentId: string,
  expectedRefundPaise: number,
): Promise<RefundCharge[]> {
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
  // The cancel pays what was still due back on the booking, so only what it leaves unpaid is added.
  // Read after the balances: a refund that settles between the two then counts twice, never not at all.
  const charge = async (due: { paymentId: string; newPaise: number }[]) => {
    const committed = await prisma.$transaction((tx) =>
      readBookingCommittedRefunds(tx, appointmentId),
    );
    return due.map(({ paymentId, newPaise }) => {
      const on = committed.get(paymentId);
      return on
        ? chargeOn(paymentId, on, newPaise, "all")
        : { paymentId, newPaise, priorPaise: 0 };
    });
  };
  if (appointment.webinarId || appointment.classId) {
    const payments = await prisma.payment.findMany({
      where: { appointmentId, paymentStatus: "SUCCEEDED", deletedAt: null },
      select: { id: true, amountPaise: true, ...REFUNDABLE_BALANCE_SELECT },
    });
    return charge(
      payments.map((payment) => ({
        paymentId: payment.id,
        newPaise: refundableBalancePaise(Number(payment.amountPaise), payment),
      })),
    );
  }
  const ctx = await resolveBookingRefundContext({
    appointmentId,
    consultationId: appointment.consultationId,
    mentorshipId: appointment.mentorshipId,
  });
  return ctx.paidPayment
    ? charge([
        { paymentId: ctx.paidPayment.id, newPaise: expectedRefundPaise },
      ])
    : [];
}
