import { NextResponse } from "next/server.js";
import { ZodError } from "zod";

import { BookingRuleError } from "@/lib/booking/booking-rule-error";
import { DomainVerificationRequiredError } from "@/lib/enterprise/governance";
import { IllegalTransitionError } from "@/lib/enterprise/transitions";
import {
  CronLockHeldError,
  CronLockUnavailableError,
} from "@/lib/cron/cron-lock-errors";
import {
  RefundGatewayError,
  RefundKeyReusedError,
  RefundValidationError,
} from "@/lib/payments/operations/refund";
import { IllegalEarningStatusTransitionError } from "@/lib/payments/payouts/earning-status";
import { isRefusal } from "@/lib/errors/refusal";
import { opsHeldMarkerMessage } from "@/lib/payments/operations/refund-owed";
import { OpsRefusal } from "./ops-refusal-error";

export { OpsRefusal };

const body = (
  code: string,
  error: string,
  status: number,
  detail?: Record<string, unknown>,
) => NextResponse.json({ ...detail, error, code }, { status });

/** The typed answer for a modelled refusal, or null for a real fault. */
export function refusalResponse(err: unknown): NextResponse | null {
  if (err instanceof OpsRefusal)
    return body(err.code, err.message, err.httpStatus, err.detail);
  // A domain door's typed refusal (a held refund marker, say): operator copy, not a 500.
  if (isRefusal(err))
    return body(
      err.code,
      opsHeldMarkerMessage(err, "run this again") ?? err.userMessage,
      err.httpStatus,
    );
  if (err instanceof BookingRuleError)
    return body(err.code, err.message, err.httpStatus);
  if (err instanceof RefundKeyReusedError)
    return body(err.code, err.message, err.httpStatus, err.detail);
  if (err instanceof RefundValidationError)
    return body(err.code, err.message, 409, err.detail);
  // Already paged inside refundPayment; the operator gets the code, not a 500.
  if (err instanceof RefundGatewayError)
    return body(err.code, err.message, 502);
  if (err instanceof IllegalTransitionError)
    return body(err.code, err.message, err.httpStatus);
  if (err instanceof DomainVerificationRequiredError)
    return body(err.code, err.message, err.httpStatus);
  if (err instanceof IllegalEarningStatusTransitionError)
    return body("ILLEGAL_EARNING_TRANSITION", err.message, 409);
  if (err instanceof CronLockHeldError)
    return body("ALREADY_RUNNING", "This job is already running.", 409);
  // #1822 Q-2 — no lock is possible (Redis down): an expected refusal, not a fault.
  if (err instanceof CronLockUnavailableError)
    return body(
      "LOCK_UNAVAILABLE",
      "The job lock is unavailable right now — try again shortly.",
      503,
    );
  if (err instanceof ZodError)
    return body(
      "INVALID_BODY",
      err.issues[0]?.message ?? "Invalid request",
      400,
    );
  return null;
}

/** The code a refusal carries, for the audit row of a door that failed. */
export function refusalCode(err: unknown): string {
  if (err && typeof err === "object" && "code" in err) {
    const code = (err as { code: unknown }).code;
    if (typeof code === "string") return code;
  }
  return "FAILED";
}
