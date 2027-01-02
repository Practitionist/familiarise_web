import { NextRequest, NextResponse } from "next/server";

import { getSession } from "@/lib/auth-server";
import { ownSeatPaymentId } from "@/lib/data/viewer-seats";
import { reportSentryError } from "@/lib/observability/report";
import { applyRateLimit, checkoutContextLimiter } from "@/lib/rate-limit";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";
import { ownOpenOrderHoldsForCheckout } from "@/lib/payments/checkout/own-open-order";
import { checkoutSchema, type CheckoutInput } from "@/schemas/checkout";

/** The event a seat is bought on; null for every other item. */
function eventOf({ appointmentType, eventId }: CheckoutInput) {
  if (!eventId) return null;
  if (appointmentType === "WEBINAR") return { webinarId: eventId };
  return appointmentType === "CLASS" ? { classId: eventId } : null;
}

/**
 * The buyer's own open order for this item, so a page that finds the time taken can
 * send them back to it, and the referral credit it holds, which checkout counts as available.
 */
export async function POST(req: NextRequest) {
  const session = await getSession();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const rl = await applyRateLimit(checkoutContextLimiter, session.user.id);
  if (rl) return rl;
  const parsed = checkoutSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "A checkout item is required" },
      { status: 400 },
    );
  }
  try {
    const held = await ownOpenOrderHoldsForCheckout(
      session.user.id,
      parsed.data,
    );
    // The page can't know the organisation a seat was taken for, so its own seat is found without one.
    const event = held.paymentId ? null : eventOf(parsed.data);
    return NextResponse.json({
      paymentId: event
        ? await ownSeatPaymentId(session.user.id, event)
        : held.paymentId,
      heldCreditsPaise: held.creditsPaise,
      currency: SETTLEMENT_CURRENCY,
    });
  } catch (error) {
    reportSentryError(error, { subsystem: "checkout", op: "own-open-order" });
    return NextResponse.json(
      { error: "Failed to read your open order" },
      { status: 500 },
    );
  }
}
