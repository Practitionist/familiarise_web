/**
 * What a payout failure means, read from RazorpayX's `status_details.reason` and `.source`: the
 * destination cannot take money (BAD_ACCOUNT), a retry soon may work (TRANSIENT), or anything
 * else (OTHER). OTHER is the safe default: it changes nothing beyond returning the earnings.
 * Source: RazorpayX's payout status-details reference (razorpay.com/docs/errors/x/payout-status-details).
 */
import type { PayoutFailureClass } from "@prisma/client";
import type { RunFailureReporter } from "@/lib/observability/run-failures";

/** What RazorpayX said about one failed, rejected, cancelled or returned payout. */
export interface GatewayFailure {
  /** `status_details.reason`, else `error.reason`; null when RazorpayX sent none. */
  code: string | null;
  /** `status_details.source`, else `error.source`. */
  source: string | null;
  /** RazorpayX's own status for the payout, lower-cased: failed, rejected, cancelled or reversed. */
  gatewayStatus: string;
}

export interface ClassifiedFailure {
  cls: PayoutFailureClass;
  /** False only for a code this table does not list; such a code is reported once per run. */
  known: boolean;
  /** The normalised code, or null when RazorpayX sent none. */
  code: string | null;
  source: string | null;
}

/** The destination cannot take money: the payee must verify an account again. */
const BAD_ACCOUNT_CODES = new Set([
  "bank_account_closed",
  "bank_account_frozen",
  "bank_account_invalid",
  "beneficiary_account_dormant",
  "invalid_ifsc_code",
  "beneficiary_account_invalid",
  "beneficiary_vpa_invalid",
  "invalid_beneficiary",
]);

/** A bank, NPCI, gateway or platform-side outage that RazorpayX says to retry after about 30 minutes. */
const TRANSIENT_CODES = new Set([
  "beneficiary_bank_failure",
  "beneficiary_bank_offline",
  "beneficiary_bank_technical_error",
  "beneficiary_psp_offline",
  "npci_beneficiary_timeout",
  "gateway_down",
  "gateway_technical_error",
  "gateway_timeout",
  "server_error_temporary",
  "insufficient_funds",
  "amount_limit_exhausted_neft",
]);

/** Listed codes that need a person or a different rail, never an automatic retry. */
const OTHER_CODES = new Set([
  "beneficiary_bank_rejected",
  "transaction_limit_exceeded",
  "imps_not_allowed",
  "server_error",
]);

/** Lower case, with runs of spaces and hyphens as one underscore; null for blank. */
function normalise(value: string | null): string | null {
  const text = value
    ?.trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
  return text ? text : null;
}

export function classifyPayoutFailure(
  failure: GatewayFailure,
): ClassifiedFailure {
  const code = normalise(failure.code);
  const source = normalise(failure.source);
  const status = failure.gatewayStatus.trim().toLowerCase();
  const other = (known: boolean): ClassifiedFailure => ({
    cls: "OTHER",
    known,
    code,
    source,
  });
  // A rejection is a decision in the approval workflow and a cancellation is ours: neither is a bank answer.
  if (status === "rejected" || status === "cancelled") return other(true);
  if (code === null) return other(true);
  if (BAD_ACCOUNT_CODES.has(code)) {
    return { cls: "BAD_ACCOUNT", known: true, code, source };
  }
  if (TRANSIENT_CODES.has(code)) {
    return { cls: "TRANSIENT", known: true, code, source };
  }
  return other(OTHER_CODES.has(code));
}

/** The class of a failure nothing at RazorpayX reported: a send refused or never made. */
export const LOCAL_FAILURE: ClassifiedFailure = {
  cls: "OTHER",
  known: true,
  code: null,
  source: null,
};

/** A status read's failure code this table does not list joins the run's one report, never one per payout. */
export function noteUnknownFailureCode(
  failures: Pick<RunFailureReporter, "add">,
  payoutId: string,
  failure: GatewayFailure | undefined,
): void {
  if (!failure) return;
  const classified = classifyPayoutFailure(failure);
  if (classified.known) return;
  failures.add(
    "payout.failure-code-unknown",
    new Error(
      "RazorpayX reported a payout failure code this table does not list",
    ),
    {
      payoutId,
      failureCode: classified.code,
      failureSource: classified.source,
    },
    { level: "warning" },
  );
}
