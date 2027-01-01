/**
 * RazorpayX payout reads shared by both rails and every reconciling job: one
 * payout by its gateway id, and the payouts held under a reference id. What an
 * answer proves is decided by `classifyPayoutStatusRead` in shared-lifecycle.
 */

import { razorpayPayoutErrorSchema } from "@/schemas/webhooks/razorpay";
import {
  type GatewayPayoutFacts,
  classifyPayoutStatusRead,
  debitAccountDoubt,
  gatewayKnowsPayout,
  ParkedPayoutGatewayCheckError,
} from "@/lib/payments/payouts/shared-lifecycle";
import {
  debitAccountFingerprint,
  getRazorpayPayoutsService,
  RazorpayXHttpError,
  resolveRazorpayXCredentials,
} from "@/lib/payments/payouts/razorpay-payouts";
import { gatewayCurrencySchema } from "@/schemas/webhooks/razorpay";
import {
  parsePayoutFee,
  type PayoutFee,
} from "@/lib/payments/ledger/payout-fee";

/** What a gateway read about one payout needs: the debit account its first send recorded. */
export interface PayoutReadScope {
  debitAccountHash: string | null;
}

/** RazorpayX may not be asked about this payout under the debit account configured now. */
export type OtherDebitAccount = {
  kind: "other_debit_account";
  cause: "DEBIT_ACCOUNT_CHANGED" | "DEBIT_ACCOUNT_UNVERIFIED";
  detail: string;
};

/** Every read about a payout first requires the debit account its first send recorded to be the one configured now. */
function otherDebitAccount(payout: PayoutReadScope): OtherDebitAccount | null {
  const doubt = debitAccountDoubt(
    payout.debitAccountHash,
    debitAccountFingerprint(),
  );
  return doubt && { kind: "other_debit_account", ...doubt };
}

/**
 * The door's refusal when RazorpayX may not be asked about a payout here: it was
 * sent under another debit account, or it recorded none (it predates recorded
 * send evidence and needs an audited resolution, which is not built yet).
 */
export function assertPayoutReadable(payout: PayoutReadScope): void {
  const other = otherDebitAccount(payout);
  if (!other) return;
  if (other.cause === "DEBIT_ACCOUNT_CHANGED") {
    throw new ParkedPayoutGatewayCheckError(
      "PAYOUT_SENT_UNDER_ANOTHER_DEBIT_ACCOUNT",
      "This payout was sent under a RazorpayX debit account other than the one configured now, so RazorpayX cannot be asked about it here and nothing was changed. Settle it against that account's statement.",
    );
  }
  throw new ParkedPayoutGatewayCheckError(
    "PAYOUT_PREDATES_SEND_EVIDENCE",
    "This payout predates the record of the debit account and fund account its first send used, so it can be neither bound nor failed here: it needs an audited resolution, which is not built yet. Nothing was changed.",
  );
}

// `unknown_id` (the gateway says it has no record of the id) and `gateway_error`
// (unreachable, down, bad auth) are both doubt: neither proves no money moved.
export type PayoutLookup =
  | {
      kind: "status";
      status: string;
      failureMessage?: string;
      failureReason?: string;
      /** `status_details.reason` and `.source`, the code a failure is classified by. */
      failureCode?: string;
      failureSource?: string;
      utr?: string;
      /** What the gateway holds for the payout, when the body carries it: amount, currency, `reference_id` and fund account. */
      amountPaise?: number;
      currency?: string | null;
      referenceId?: string | null;
      fundAccountId?: string | null;
      /** The RazorpayX id read, which the payout's fee journal is keyed on. */
      gatewayPayoutId?: string;
      /** RazorpayX's fee and GST on the payout, once it is processing. */
      fee?: PayoutFee | null;
    }
  | { kind: "unknown_id"; detail: string }
  | { kind: "gateway_error"; detail: string }
  | OtherDebitAccount;

/**
 * Query RazorpayX for a payout's status by its gateway id, only under the debit
 * account the payout's first send recorded.
 */
export async function getRazorpayPayoutStatus(
  providerPayoutId: string,
  payout: PayoutReadScope,
): Promise<PayoutLookup> {
  const other = otherDebitAccount(payout);
  if (other) return other;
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
      error?: unknown;
      fees?: unknown;
      tax?: unknown;
    };
    // The deprecated `error` object is read as the webhook reads it, so both paths store the same code.
    const legacy = razorpayPayoutErrorSchema.safeParse(raw.error);
    const legacyError = legacy.success ? legacy.data : null;
    const text = (v: unknown) => (typeof v === "string" && v ? v : null);
    return {
      kind: "status",
      status: payout.status,
      amountPaise: Number.isSafeInteger(raw.amount)
        ? (raw.amount as number)
        : undefined,
      currency: gatewayCurrencySchema.nullish().parse(raw.currency),
      referenceId: text(raw.reference_id),
      fundAccountId: text(raw.fund_account_id),
      gatewayPayoutId: providerPayoutId,
      fee: parsePayoutFee(raw.fees, raw.tax),
      failureReason:
        payout.failure_reason ??
        payout.status_details?.description ??
        payout.status_details?.reason ??
        legacyError?.description ??
        legacyError?.reason ??
        undefined,
      failureCode:
        payout.status_details?.reason ?? legacyError?.reason ?? undefined,
      failureSource:
        payout.status_details?.source ?? legacyError?.source ?? undefined,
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
  | { kind: "gateway_error"; detail: string }
  | OtherDebitAccount;

/**
 * #1846 N1 — find the RazorpayX payout created for one of our payout rows by
 * its `reference_id`. A submit whose reply was lost leaves the row with no
 * provider id, and this is how reconcile learns whether the transfer exists
 * before it resubmits or fails the row. `none` is the only answer that makes
 * a resubmission safe; more than one match is left to an operator.
 */
export async function findRazorpayPayoutByReference(
  payout: PayoutReadScope & { id: string },
  opts: { neverSent?: boolean } = {},
): Promise<ReferenceLookup> {
  // A payout never sent recorded no debit account; it is read under the one configured now.
  if (!opts.neverSent) {
    const other = otherDebitAccount(payout);
    if (other) return other;
  }
  const referenceId = payout.id;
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
  payout: PayoutReadScope,
): Promise<GatewayPayoutFacts> {
  assertPayoutReadable(payout);
  const lookup = await getRazorpayPayoutStatus(gatewayPayoutId, payout);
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

/**
 * Before an operator's "not paid" releases a parked payout's earnings, RazorpayX
 * is asked by the payout's own reference under its recorded debit account; a
 * payout held there, or a read that proves nothing, refuses.
 */
export async function assertNoGatewayPayoutUnderReference(
  payout: PayoutReadScope & { id: string },
): Promise<void> {
  assertPayoutReadable(payout);
  const ref = await findRazorpayPayoutByReference(payout);
  if (ref.kind === "none") return;
  if (ref.kind === "found" || ref.kind === "ambiguous") {
    throw new ParkedPayoutGatewayCheckError(
      "GATEWAY_KNOWS_PAYOUT",
      "RazorpayX holds a payout under this payout's reference, so it was not failed. Bind it as paid so its status settles it.",
    );
  }
  throw new ParkedPayoutGatewayCheckError(
    "GATEWAY_UNREADABLE",
    "RazorpayX could not be read just now, so nothing was changed. Try again.",
  );
}
