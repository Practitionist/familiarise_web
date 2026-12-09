/**
 * Currency guards. Settlement is INR only: every stored amount is INR paise
 * and no row stores a currency, so these guards check vendor-supplied codes.
 */
import type { PaymentGateway } from "@prisma/client";
import { PaymentError } from "../core/types";

import {
  SETTLEMENT_CURRENCY,
  type SettlementCurrency,
} from "@/lib/payments/settlement-currency";

export { SETTLEMENT_CURRENCY, type SettlementCurrency };

/**
 * A gateway's currency code, checked against INR. Null or undefined reads as
 * INR; a blank or any other code throws, so a webhook dead-letters it.
 */
export function toSettlementCurrency(
  raw: string | null | undefined,
): SettlementCurrency {
  if (raw === null || raw === undefined) return SETTLEMENT_CURRENCY;
  const up = raw.trim().toUpperCase();
  if (up === SETTLEMENT_CURRENCY) return SETTLEMENT_CURRENCY;
  throw new Error(
    `Unsupported currency code from gateway: ${up === "" ? "<blank>" : raw}`,
  );
}

/**
 * The last gate before a gateway mints an order. Settlement is INR-only by
 * design (ADR 15 + #783: the ledger is INR-denominated), and every amount
 * handed to a gateway is INR paise.
 *
 * #1396 — `createRazorpayOrder` forwarded whatever currency its caller read
 * from the database. `POST /api/organizations` accepted USD/EUR/GBP into
 * `BillingAccount.currency`, so a wallet top-up of 100000 paise (₹1,000) went
 * out as `{ amount: 100000, currency: "USD" }` — which Razorpay reads as
 * $1,000.00, because non-INR amounts are denominated in the target currency's
 * own subunit. The audit row still said ₹1,000 and the capture webhook credited
 * INR paise into the INR ledger. Throwing here makes that a 500 on a misconfigured
 * account instead of a 100x charge on a real card.
 *
 * Returns the canonical `SETTLEMENT_CURRENCY` so callers forward the normalised
 * code to the gateway instead of the raw (possibly padded/lowercased) input.
 */
export function assertInrSettlement(
  currency: string,
  operation: string,
  gateway?: PaymentGateway,
): SettlementCurrency {
  let normalized: SettlementCurrency | null = null;
  try {
    normalized = toSettlementCurrency(currency);
  } catch {
    normalized = null;
  }
  if (normalized !== SETTLEMENT_CURRENCY) {
    // #1564 — the code is registered at 422 in BUSINESS_ERROR_CODES; the
    // httpStatus stamp lets routes that read the shape directly agree.
    throw Object.assign(
      new PaymentError(
        `Cannot ${operation} in ${currency}: settlement is INR-only by design (ADR 15). ` +
          "Every stored amount is INR paise and the ledger is INR-denominated, so a " +
          "non-INR order would be charged in the target currency's subunit while the " +
          "platform recorded rupees.",
        "NON_INR_SETTLEMENT",
        gateway,
      ),
      { httpStatus: 422 },
    );
  }
  return normalized;
}
