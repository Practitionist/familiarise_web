/** A learner's own seat leave as the dialog sends it: the preview's terms, then the commit bound to them. */
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import {
  leaveEventSeat,
  quoteSeatLeave,
  type EventKind,
} from "../../../lib/booking/seat-leave";
import { shownSeatQuote } from "../../../lib/appointments/seat-leave-requote";
import {
  seatLeaveRequest,
  type SeatLeaveClick,
} from "../../../schemas/seat-leave";

type SeatRef = {
  kind: EventKind;
  eventId: string;
  userId: string;
  exit?: boolean;
};

/** The body the confirm click sends for the preview shown now; empty when the preview refuses. */
export async function shownSeatTerms(seat: SeatRef): Promise<SeatLeaveClick> {
  const preview = await quoteSeatLeave(seat.kind, seat.eventId, seat.userId, {
    exit: seat.exit,
  });
  return seatLeaveRequest({ ...seat, quote: shownSeatQuote(preview) }).body;
}

/** Previews, then leaves (or exits) bound to exactly what the preview showed. */
export async function leaveAsShown(seat: SeatRef) {
  const expected = await shownSeatTerms(seat);
  return leaveEventSeat({
    ...seat,
    actorUserId: seat.userId,
    isSelfLeave: true,
    expected,
  });
}

/** The learner spent `paise` of referral credit on this seat's payment (the credits rail's only source). */
export async function spendReferralCredit(
  userId: string,
  paymentId: string,
  paise: number,
) {
  const credit = await prisma.referralCredit.create({
    data: {
      userId,
      amountPaise: BigInt(paise),
      usedAmountPaise: BigInt(paise),
      remainingAmountPaise: BigInt(0),
      source: "REFEREE_BONUS",
      state: "VESTED",
      vestedAt: new Date(),
      usedAt: new Date(),
      expiresAt: new Date(Date.now() + 90 * 24 * 3_600_000),
      idempotencyKey: `dbtier-credit:${randomUUID()}`,
    },
  });
  await prisma.referralCreditUsage.create({
    data: {
      creditId: credit.id,
      paymentId,
      amountPaise: BigInt(paise),
      originalAmountPaise: BigInt(paise),
    },
  });
}
