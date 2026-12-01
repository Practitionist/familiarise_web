/**
 * RazorpayX payout reads shared by both rails and every reconciling job: one
 * payout by its gateway id, and the payouts held under a reference id. What an
 * answer proves is decided by `classifyPayoutStatusRead` in shared-lifecycle.
 */

import {
  type GatewayPayoutFacts,
  classifyPayoutStatusRead,
  gatewayKnowsPayout,
  ParkedPayoutGatewayCheckError,
} from "@/lib/payments/payouts/shared-lifecycle";
import {
  getRazorpayPayoutsService,
  RazorpayXHttpError,
  resolveRazorpayXCredentials,
} from "@/lib/payments/payouts/razorpay-payouts";

// `unknown_id` (the gateway says it has no record of the id) and `gateway_error`
// (unreachable, down, bad auth) are both doubt: neither proves no money moved.
export type PayoutLookup =
  | {
      kind: "status";
      status: string;
      failureMessage?: string;
      failureReason?: string;
      utr?: string;
      /** What the gateway holds for the payout, when the body carries it: amount, currency, `reference_id` and fund account. */
      amountPaise?: number;
      currency?: string | null;
      referenceId?: string | null;
      fundAccountId?: string | null;
    }
  | { kind: "unknown_id"; detail: string }
  | { kind: "gateway_error"; detail: string };

/**
 * Query RazorpayX for payout status
 */
export async function getRazorpayPayoutStatus(
  providerPayoutId: string,
): Promise<PayoutLookup> {
  // #1407 — the same resolver the disbursement path uses, so the lookup
  // authenticates as the RazorpayX merchant rather than the checkout one.
  const { keyId, keySecret } = resolveRazorpayXCredentials();

  if (!keyId || !keySecret) {
    console.warn("RazorpayX credentials not configured");
    return {
      kind: "gateway_error",
      detail: "RazorpayX credentials not configured",
    };
  }

  try {
    const payout =
      await getRazorpayPayoutsService().fetchPayout(providerPayoutId);
    // The client does not re-case the body, so it keeps RazorpayX's snake_case fields.
    const raw = payout as {
      amount?: unknown;
      currency?: unknown;
      reference_id?: unknown;
      fund_account_id?: unknown;
    };
    const text = (v: unknown) => (typeof v === "string" && v ? v : null);
    return {
      kind: "status",
      status: payout.status,
      amountPaise: Number.isSafeInteger(raw.amount)
        ? (raw.amount as number)
        : undefined,
      currency: text(raw.currency),
      referenceId: text(raw.reference_id),
      fundAccountId: text(raw.fund_account_id),
      failureReason:
        payout.failure_reason ??
        payout.status_details?.description ??
        payout.status_details?.reason ??
        undefined,
      // #677 PM-15 — RazorpayX returns the bank UTR on a processed payout;
      // capture it so the COMPLETED delegation can persist the reference.
      utr: payout.utr,
    };
  } catch (error) {
    // #1761 — 404 is always unknown_id; a 400 is only unknown_id when the
    // description names a missing/invalid id, else it's a real error.
    if (error instanceof RazorpayXHttpError) {
      const isMissingIdReason = /does not exist|not found|invalid id/i.test(
        error.message,
      );
      if (
        error.httpStatus === 404 ||
        (error.httpStatus === 400 && isMissingIdReason)
      ) {
        return { kind: "unknown_id", detail: error.message };
      }
    }
    console.error(`Failed to get RazorpayX payout status: ${error}`);
    return {
      kind: "gateway_error",
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

/** What RazorpayX holds under one of our payout ids used as `reference_id`. */
export type ReferenceLookup =
  | { kind: "found"; providerPayoutId: string }
  | { kind: "none" }
  | { kind: "ambiguous"; detail: string }
  | { kind: "gateway_error"; detail: string };

/**
 * #1846 N1 — find the RazorpayX payout created for one of our payout rows by
 * its `reference_id`. A submit whose reply was lost leaves the row with no
 * provider id, and this is how reconcile learns whether the transfer exists
 * before it resubmits or fails the row. `none` is the only answer that makes
 * a resubmission safe; more than one match is left to an operator.
 */
export async function findRazorpayPayoutByReference(
  referenceId: string,
): Promise<ReferenceLookup> {
  try {
    const page = await getRazorpayPayoutsService().listPayouts({
      referenceId,
      count: 10,
    });
    // Only a well-formed collection answers the question: a body with no item list proves nothing.
    const rawItems: unknown = (page as { items?: unknown } | null)?.items;
    if (!Array.isArray(rawItems)) {
      return {
        kind: "gateway_error",
        detail: `RazorpayX answered the payout list for reference ${referenceId} without an item list`,
      };
    }
    // The client does not re-case the body, so items keep RazorpayX's
    // snake_case fields.
    const items = rawItems as Array<{
      id: string;
      reference_id?: string | null;
    }>;
    const matches = items.filter((item) => item.reference_id === referenceId);
    // Payouts under other references mean the filter was not applied, so their absence proves nothing.
    if (matches.length === 0 && items.length > 0) {
      return {
        kind: "gateway_error",
        detail: `RazorpayX returned ${items.length} payout(s), none under reference ${referenceId}: the reference filter was not applied`,
      };
    }
    if (matches.length === 0) return { kind: "none" };
    if (matches.length > 1) {
      return {
        kind: "ambiguous",
        detail: `${matches.length} RazorpayX payouts carry reference ${referenceId}: ${matches.map((m) => m.id).join(", ")}`,
      };
    }
    return { kind: "found", providerPayoutId: matches[0].id };
  } catch (error) {
    return {
      kind: "gateway_error",
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Asks the gateway what it holds under a payout id, before an operator's
 * finding is applied to it. A read that fails proves nothing and refuses the
 * action.
 */
export async function readGatewayPayoutFacts(
  gatewayPayoutId: string,
): Promise<GatewayPayoutFacts> {
  const lookup = await getRazorpayPayoutStatus(gatewayPayoutId);
  const knowledge = gatewayKnowsPayout(classifyPayoutStatusRead(lookup));
  if (knowledge === "UNREADABLE") {
    throw new ParkedPayoutGatewayCheckError(
      "GATEWAY_UNREADABLE",
      "RazorpayX could not be read just now, so nothing was changed. Try again.",
    );
  }
  if (knowledge === "UNKNOWN" || lookup.kind !== "status") {
    return { known: false };
  }
  return {
    known: true,
    amountPaise: lookup.amountPaise ?? null,
    currency: lookup.currency ?? null,
    referenceId: lookup.referenceId ?? null,
    fundAccountId: lookup.fundAccountId ?? null,
  };
}
