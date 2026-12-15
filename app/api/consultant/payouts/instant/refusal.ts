import { NextResponse } from "next/server";
import type { InstantPayoutError } from "@/lib/payments/payouts/payout-service";

export const NO_STORE = { "Cache-Control": "no-store" };

/** One answer for a refused "Get paid now" and its preview, so the two never differ for the same state. */
export function instantPayoutRefusal(error: InstantPayoutError): NextResponse {
  return NextResponse.json(
    { error: error.userMessage, code: error.code, reason: error.reason },
    { status: error.httpStatus, headers: NO_STORE },
  );
}
