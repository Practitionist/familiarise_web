import {
  BackupInterestStatus,
  PaymentStatus,
  type Prisma,
} from "@prisma/client";

import { paidParticipant } from "@/lib/booking/participants";
import { seatGatewayDeadline } from "@/lib/payments/constants";
import { readSeatRefusals } from "@/lib/payments/checkout/seats";
import { PRE_MINT_INTENT_PREFIX } from "@/lib/payments/pre-mint-intent";
import prisma from "@/lib/prisma";

/** The viewer's own seat whose payment is still open, and the order that finishes it. */
export interface UnfinishedSeat {
  appointmentId: string;
  paymentId: string;
  /** When the hold ends; null when the order names no end. */
  heldUntil: Date | null;
  /** False in the hold's last minutes, kept for a payment already on its way: the pay page takes none by then. */
  payable: boolean;
}

/** An event the viewer can't take a seat on again, and why. */
export interface RefusedSeat {
  appointmentId: string;
  reason: string;
}

/** A held seat's order its buyer can still open and pay. */
const openSeatPayment = (
  userId: string,
  now: Date,
): Prisma.PaymentWhereInput => ({
  userId,
  paymentStatus: PaymentStatus.PENDING,
  deletedAt: null,
  OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
  // A row whose order is not minted yet has nothing to open.
  NOT: { paymentIntent: { startsWith: PRE_MINT_INTENT_PREFIX } },
});

/**
 * The viewer's own seats on these appointments: registered ones, and ones held
 * by an order still open to pay. A seat whose hold has ended is neither; `refused`
 * are the events checkout would not sell them again, with its reason. A plan
 * page is shared across viewers, so this is read for the one signed-in viewer
 * and handed down by the server component; it never rides in the plan payload.
 */
export async function viewerSeats(
  userId: string | null | undefined,
  appointmentIds: readonly string[],
  now: Date = new Date(),
): Promise<{
  registered: string[];
  unfinished: UnfinishedSeat[];
  refused: RefusedSeat[];
}> {
  if (!userId || appointmentIds.length === 0) {
    return { registered: [], unfinished: [], refused: [] };
  }
  const [seats, refused] = await Promise.all([
    prisma.appointmentParticipant.findMany({
      where: {
        userId,
        role: "LEARNER",
        appointmentId: { in: [...appointmentIds] },
        OR: [
          paidParticipant(),
          {
            status: "HELD",
            payment: { is: openSeatPayment(userId, now) },
          },
        ],
      },
      select: {
        appointmentId: true,
        payment: { select: { id: true, paymentStatus: true, expiresAt: true } },
      },
    }),
    readSeatRefusals(prisma, userId, appointmentIds),
  ]);
  const registered: string[] = [];
  const unfinished: UnfinishedSeat[] = [];
  for (const { appointmentId, payment } of seats) {
    if (payment?.paymentStatus === PaymentStatus.PENDING) {
      unfinished.push({
        appointmentId,
        paymentId: payment.id,
        heldUntil: payment.expiresAt,
        payable:
          !payment.expiresAt || seatGatewayDeadline(payment.expiresAt) > now,
      });
    } else registered.push(appointmentId);
  }
  return { registered, unfinished, refused };
}

/**
 * The open order of the viewer's own held seat on this event, whichever
 * organisation it was taken for: a person holds at most one seat on an event.
 */
export async function ownSeatPaymentId(
  userId: string,
  event: { webinarId: string } | { classId: string },
  now: Date = new Date(),
): Promise<string | null> {
  const seat = await prisma.appointmentParticipant.findFirst({
    where: {
      userId,
      role: "LEARNER",
      status: "HELD",
      appointment: event,
      payment: { is: openSeatPayment(userId, now) },
    },
    select: { paymentId: true },
  });
  return seat?.paymentId ?? null;
}

/** Which of these appointments the viewer is on the notify-me list of, read the same way. */
export async function viewerWaitlistAppointmentIds(
  userId: string | null | undefined,
  appointmentIds: readonly string[],
): Promise<string[]> {
  if (!userId || appointmentIds.length === 0) return [];
  const rows = await prisma.appointmentWaitlist.findMany({
    where: {
      userId,
      appointmentId: { in: [...appointmentIds] },
      status: {
        in: [BackupInterestStatus.WAITING, BackupInterestStatus.NOTIFIED],
      },
    },
    select: { appointmentId: true },
  });
  return rows.map((row) => row.appointmentId);
}
