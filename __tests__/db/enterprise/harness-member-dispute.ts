/** A bank dispute on a member's own payment beside a booking, as the gateway's events bring it. */
import { randomUUID } from "node:crypto";

import type { PaidWhole } from "./harness-member-paid";
import {
  handleDisputeCreated,
  handleDisputeUpdated,
} from "../../../app/api/webhooks/utils";
import prisma from "../../../lib/prisma";

/** Opens a dispute on a member's own payment; `as` is the status it is first seen with. */
export async function disputed(
  sideId: string,
  amountPaise: number,
  as = "open",
  taken: number | null = null,
) {
  const { gatewayPaymentId } = await prisma.payment.findUniqueOrThrow({
    where: { id: sideId },
    select: { gatewayPaymentId: true },
  });
  const id = `disp_member_${randomUUID()}`;
  const answer = await handleDisputeCreated(
    id,
    gatewayPaymentId!,
    amountPaise,
    "INR",
    "goods_not_received",
    as,
    null,
    false,
    { amountDeductedPaise: taken },
  );
  const decide = (status: string, figure: number | null) =>
    handleDisputeUpdated(id, status, null, null, figure);
  return {
    id,
    chargeId: gatewayPaymentId!,
    answer,
    decide,
    lose: () => decide("lost", amountPaise),
    win: () => decide("won", 0),
  };
}

export type Booking = Pick<PaidWhole, "parentId">;
/** The booking's pay as it stands: each row's status, what is left of it, and the disputes that hold it. */
export async function payOf({ parentId }: Booking) {
  const rows = await prisma.expertEarnings.findMany({
    where: { paymentId: parentId },
    select: {
      status: true,
      expertSharePaise: true,
      refundedSharePaise: true,
      holds: {
        where: { releasedAt: null, reason: "DISPUTE" },
        select: { id: true },
      },
    },
  });
  return {
    statuses: [...new Set(rows.map((r) => r.status))],
    left: rows.reduce(
      (sum, r) => sum + r.expertSharePaise - r.refundedSharePaise,
      0,
    ),
    held: rows.some((r) => r.holds.length > 0),
  };
}
