/** A learner's own seat leave as the dialog sends it: the preview's terms, then the commit bound to them. */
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
