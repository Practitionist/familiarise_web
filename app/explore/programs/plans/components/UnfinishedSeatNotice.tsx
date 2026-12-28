import Link from "next/link";

import { PRIMARY } from "@/components/explore/details/styles";
import type { UnfinishedSeat } from "@/lib/data/viewer-seats";
import { seatGatewayDeadline } from "@/lib/payments/constants";
import { payPagePath } from "@/lib/payments/pay-link-href";
import { formatInViewerZone } from "@/lib/time/viewer-zone";

import { PANEL_ACTION } from "./panel";

/** A seat held on a payment the viewer has not finished: the last moment to pay, as the pay page gives it, and the way there. */
export function UnfinishedSeatNotice({
  seat,
  zone,
  className = `${PRIMARY} ${PANEL_ACTION}`,
}: Readonly<{ seat: UnfinishedSeat; zone: string; className?: string }>) {
  const until = seat.heldUntil
    ? `until ${formatInViewerZone(seatGatewayDeadline(new Date(seat.heldUntil)), zone, "d MMM, h:mm a zzz")}`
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
