import Link from "next/link";

import { PRIMARY } from "@/components/explore/details/styles";
import type { UnfinishedSeat } from "@/lib/data/viewer-seats";
import { seatGatewayDeadline } from "@/lib/payments/constants";
import { payPagePath } from "@/lib/payments/pay-link-href";
import { formatInViewerZone } from "@/lib/time/viewer-zone";

import { PANEL_ACTION } from "./panel";

const PATTERN = "d MMM, h:mm a zzz";

/** The same on a phone's bar, whose action leads to the notice. */
export const unfinishedSeatBar = (seat: UnfinishedSeat) =>
  seat.payable
    ? { note: "Payment not finished", action: "Finish payment" }
    : { note: "Time to pay has ended", action: "See details" };

/**
 * A seat held on a payment the viewer has not finished: the last moment to pay, as the pay page gives it, and
 * the way there. Once that moment passed the pay page takes nothing, so this offers nothing to pay either.
 */
export function UnfinishedSeatNotice({
  seat,
  zone,
  className = `${PRIMARY} ${PANEL_ACTION}`,
}: Readonly<{ seat: UnfinishedSeat; zone: string; className?: string }>) {
  const heldUntil = seat.heldUntil ? new Date(seat.heldUntil) : null;
  if (!seat.payable && heldUntil) {
    return (
      <>
        <p className="mt-3 font-bold">
          The time to pay for this seat has ended
        </p>
        <p>{`If you already paid, don't pay again: we confirm your seat or refund you in full. If you didn't pay, you can take a seat again after ${formatInViewerZone(heldUntil, zone, PATTERN)}.`}</p>
      </>
    );
  }
  const until = heldUntil
    ? `until ${formatInViewerZone(seatGatewayDeadline(heldUntil), zone, PATTERN)}`
    : "for a short time";
  return (
    <>
      <p className="mt-3 font-bold">Your payment is not finished</p>
      <p>{`We hold your seat ${until}. Finish paying to keep it.`}</p>
      <Link
        href={payPagePath(seat.paymentId)}
        data-panel-action
        className={className}
      >
        Finish your payment
      </Link>
    </>
  );
}
