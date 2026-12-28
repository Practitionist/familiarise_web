import { NextResponse } from "next/server";

import { isGatewayCallTimeout } from "@/lib/payments/core/types";

const RETRY_AFTER_SECONDS = 5;

/**
 * A money door's answer when its gateway order got no answer in time; null for any other error.
 * The gateway may still create that order, but its id reached nobody, so it can't be paid and a
 * retry is safe. The order's creation has already reported the timeout.
 */
export function orderTimeoutAnswer(error: unknown): NextResponse | null {
  if (!isGatewayCallTimeout(error)) return null;
  return NextResponse.json(
    {
      error:
        "The payment provider didn't answer in time. You have not been charged. Try again in a moment.",
      code: "GATEWAY_TIMEOUT",
      retryAfter: RETRY_AFTER_SECONDS,
    },
    { status: 503, headers: { "Retry-After": String(RETRY_AFTER_SECONDS) } },
  );
}
