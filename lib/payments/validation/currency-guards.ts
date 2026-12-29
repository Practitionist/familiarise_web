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
 * A gateway currency the books refuse. No retry changes the answer, so a
 * webhook dead-letters it and a job leaves its row as it was.
 */
export class GatewayCurrencyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GatewayCurrencyError";
  }
}

/** A captured payment in a currency other than INR, its amount in that currency's minor units. */
export interface ForeignCapture {
  paymentId: string;
  amount: number;
  currency: string;
}

/** An order whose only captured money is not in INR: it settles nothing, and a recovery parks it. */
export class ForeignCaptureError extends GatewayCurrencyError {
  constructor(
    orderId: string,
    readonly captures: ForeignCapture[],
  ) {
    const [{ amount, currency }] = captures;
    super(
      `Order ${orderId} captured ${amount} ${currency}, not positive whole INR paise`,
    );
    this.name = "ForeignCaptureError";
  }
}

const refusedCode = (raw: string, expected: string): GatewayCurrencyError =>
  new GatewayCurrencyError(
    `Unsupported currency code from gateway: ${raw.trim() === "" ? "<blank>" : raw.slice(0, 20)}${
      expected === SETTLEMENT_CURRENCY ? "" : `, expected ${expected}`
    }`,
  );

/**
 * A gateway's currency code, trimmed and upper-cased. Null or undefined reads
 * as INR; a blank, or anything that is not three letters, throws.
 */
export function gatewayCurrencyCode(raw: string | null | undefined): string {
  if (raw === null || raw === undefined) return SETTLEMENT_CURRENCY;
  const code = raw.trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(code)) throw refusedCode(raw, SETTLEMENT_CURRENCY);
  return code;
}

/**
 * Throws unless a gateway's code is `expected`, the currency of the money it
 * answers for; an absent code reads as that currency.
 */
export function requireGatewayCurrency(
  raw: string | null | undefined,
  expected: string,
): void {
  if (raw === null || raw === undefined) return;
  if (raw.trim().toUpperCase() !== expected) throw refusedCode(raw, expected);
}

/** A gateway's code as the settlement currency; any code but INR throws. */
export function toSettlementCurrency(
  raw: string | null | undefined,
): SettlementCurrency {
  requireGatewayCurrency(raw, SETTLEMENT_CURRENCY);
  return SETTLEMENT_CURRENCY;
}

/**
 * The last gate before a gateway mints an order. Settlement is INR-only by
 * design (the ledger is INR-denominated; docs/finance/10-money-in/04-razorpay-gateway-and-currency.md), and every amount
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
