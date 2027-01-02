import type { Prisma } from "@prisma/client";

import { normaliseLookupQuery } from "@/lib/backoffice/lookup-query";
import { searchId } from "@/schemas/common/id";

/**
 * What an operator pastes into a money list's search box, read exactly one way:
 *
 * - text with `@` is the payer's email, matched exactly and only for a viewer
 *   who may read payer emails;
 * - `pay_…`, `order_…`, `rfnd_…` and `disp_…`, the prefix in any case, are
 *   complete gateway ids, matched exactly on their unique column;
 * - a number is an exact amount in rupees;
 * - an id-shaped text is a row id, matched exactly;
 * - anything else, from `PARTIAL_SEARCH_MIN` characters, is a fragment of a
 *   gateway id. Only this branch scans, so its result says `partial` and the
 *   list caps its count at `PARTIAL_SEARCH_COUNT_CAP`.
 */

export const PARTIAL_SEARCH_MIN = 4;
export const PARTIAL_SEARCH_COUNT_CAP = 500;

export interface MoneySearch<Where> {
  where: Where;
  /** Matched by fragment, which scans: the caller caps the count it runs. */
  partial: boolean;
}

const exact = <Where>(where: Where): MoneySearch<Where> => ({
  where,
  partial: false,
});

/** A filter no row passes. */
const NOTHING = { id: { in: [] } } satisfies Prisma.PaymentWhereInput;

/** `%` and `_` are LIKE wildcards: a fragment is matched as typed, not as a pattern. */
const fragment = (value: string) => ({
  contains: value.replace(/[\\%_]/g, (c) => `\\${c}`),
  mode: "insensitive" as const,
});

/** As typed and lower-cased, both exact, so the unique email index answers it. */
const emailIs = (search: string) => ({
  email: { in: [...new Set([search, search.toLowerCase()])] },
});

const AMOUNT = /^₹?\s*(\d[\d,]*)(?:\.(\d{1,2}))?$/;

/** "1200", "1,20,000.50" or "₹1,200" as paise; null when the text is not an amount. */
export function searchAmountPaise(search: string): number | null {
  const match = AMOUNT.exec(search.trim());
  if (!match) return null;
  const rupees = Number(match[1].replaceAll(",", ""));
  const paise = Number((match[2] ?? "").padEnd(2, "0"));
  const total = rupees * 100 + paise;
  return Number.isSafeInteger(total) ? total : null;
}

/**
 * `pay_…` and `order_…` are complete gateway ids, each matched exactly on its
 * unique column; null for any other text. Text with `@` is an email, whatever
 * it begins with.
 */
export function gatewayIdWhere(
  search: string,
): Prisma.PaymentWhereInput | null {
  if (search.includes("@")) return null;
  if (search.startsWith("pay_")) return { gatewayPaymentId: search };
  if (search.startsWith("order_")) return { paymentIntent: search };
  return null;
}

export function paymentSearch(
  raw: string,
  /** False for a viewer who may not read payer emails: an email then matches nothing. */
  { email = true }: { email?: boolean } = {},
): MoneySearch<Prisma.PaymentWhereInput> {
  const search = normaliseLookupQuery(raw);
  // Before the id prefixes: "pay_asha@example.com" is an email.
  if (search.includes("@")) {
    return exact(email ? { user: emailIs(search) } : NOTHING);
  }
  const gatewayId = gatewayIdWhere(search);
  if (gatewayId) return exact(gatewayId);
  const amountPaise = searchAmountPaise(search);
  if (amountPaise !== null) return exact({ amountPaise });
  const id = searchId(search);
  if (id) return exact({ id });
  if (search.length < PARTIAL_SEARCH_MIN) return exact(NOTHING);
  return {
    where: {
      OR: [
        { paymentIntent: fragment(search) },
        { gatewayPaymentId: fragment(search) },
      ],
    },
    partial: true,
  };
}

/**
 * The payouts list's search: `pout_…` is the gateway's payout id and an
 * id-shaped text the payout's own id, both matched exactly; anything else is a
 * bank reference (UTR) pasted whole, or part of the expert's name or email.
 */
export function payoutSearchWhere(raw: string): Prisma.ExpertPayoutWhereInput {
  const search = normaliseLookupQuery(raw);
  if (search.startsWith("pout_")) return { providerPayoutId: search };
  const id = searchId(search);
  if (id) return { id };
  return {
    OR: [
      { gatewayUtr: { equals: search, mode: "insensitive" } },
      {
        expertProfile: {
          user: {
            OR: [{ name: fragment(search) }, { email: fragment(search) }],
          },
        },
      },
    ],
  };
}

export function refundSearch(
  raw: string,
): MoneySearch<Prisma.RefundWhereInput> {
  const search = normaliseLookupQuery(raw);
  if (search.includes("@")) {
    return exact({ payment: paymentSearch(search).where });
  }
  if (search.startsWith("rfnd_")) return exact({ refundId: search });
  const amountPaise = searchAmountPaise(search);
  if (amountPaise !== null) return exact({ amountPaise });
  const id = searchId(search);
  if (id) return exact({ OR: [{ id }, { paymentId: id }] });
  const payment = paymentSearch(search);
  if (!payment.partial) return exact({ payment: payment.where });
  return {
    where: {
      OR: [{ refundId: fragment(search) }, { payment: payment.where }],
    },
    partial: true,
  };
}

export function disputeSearch(
  raw: string,
  options: { email?: boolean } = {},
): MoneySearch<Prisma.DisputeWhereInput> {
  const search = normaliseLookupQuery(raw);
  if (search.includes("@")) {
    return exact({ payment: paymentSearch(search, options).where });
  }
  if (search.startsWith("disp_")) return exact({ disputeId: search });
  // A captured payment is a booking's, or an organisation's top-up, invoice payment or held capture.
  if (search.startsWith("pay_")) {
    return exact({
      OR: [
        { payment: paymentSearch(search, options).where },
        { walletTopUp: { gatewayPaymentId: search } },
        { invoiceReceipt: { reference: search } },
        { parkedCapture: { gatewayPaymentId: search } },
      ],
    });
  }
  const amountPaise = searchAmountPaise(search);
  if (amountPaise !== null) return exact({ amountPaise });
  const id = searchId(search);
  if (id) return exact({ OR: [{ id }, { paymentId: id }] });
  const payment = paymentSearch(search, options);
  if (!payment.partial) return exact({ payment: payment.where });
  return {
    where: {
      OR: [
        { disputeId: fragment(search) },
        { payment: payment.where },
        { organization: { name: fragment(search) } },
      ],
    },
    partial: true,
  };
}
