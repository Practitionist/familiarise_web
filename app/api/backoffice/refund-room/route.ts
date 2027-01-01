/**
 * GET /api/backoffice/refund-room — what the signed-in operator may still
 * refund themselves. Read-only; the figure is the one the refund doors enforce.
 */

import { NextResponse } from "next/server";

import { supportError } from "@/lib/api/support-http";
import { requireBackofficeSurface } from "@/lib/auth-helpers";
import { refundRoomSchema } from "@/lib/backoffice/queues";
import prisma from "@/lib/prisma";
import { staffRefundRoomPaise } from "@/lib/support/money-policy";
import {
  STAFF_REFUND_PER_PAYMENT_PAISE,
  STAFF_REFUND_ROLLING_PAISE,
} from "@/lib/support/staff-refund-limits";
import { withAmountCurrency } from "@/lib/payments/settlement-currency";

export async function GET() {
  const auth = await requireBackofficeSurface("supportRefunds.executeBounded");
  if (auth.error) return auth.error;
  try {
    const { id, role } = auth.session.user;
    // An admin has no limit, so there is nothing to count.
    const room =
      role === "STAFF"
        ? {
            roomPaise: await staffRefundRoomPaise(prisma, id, new Date()),
            rollingPaise: STAFF_REFUND_ROLLING_PAISE,
            perPaymentPaise: STAFF_REFUND_PER_PAYMENT_PAISE,
          }
        : null;
    return NextResponse.json(
      withAmountCurrency(refundRoomSchema.parse({ room })),
      {
        headers: { "Cache-Control": "private, no-store" },
      },
    );
  } catch (cause) {
    return supportError({
      status: 500,
      code: "INTERNAL",
      cause,
      context: { route: "backoffice.refund-room" },
    });
  }
}
