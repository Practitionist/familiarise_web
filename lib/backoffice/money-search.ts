import type { Prisma } from "@prisma/client";

import { searchId } from "@/schemas/common/id";

/**
 * What an operator pastes into a money list's search box: a gateway id
 * (`pay_…`, `order_…`, `rfnd_…`, `disp_…`), the row's own id, the payer's
 * email, or an exact amount in rupees. One input is read one way, so a pasted
 * payment id never also matches as an amount. The row id is compared only when
 * the text is id-shaped: free text against an id column is refused, not queried.
 */

const contains = (value: string) => ({
  contains: value,
  mode: "insensitive" as const,
});

const byRowId = (search: string) => {
  const id = searchId(search);
  return id ? [{ id }] : [];
};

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

export function paymentSearchWhere(
  raw: string,
  /** False for a viewer who may not read payer emails; the email is then never matched. */
  { email = true }: { email?: boolean } = {},
): Prisma.PaymentWhereInput {
  const search = raw.trim();
  if (search.startsWith("pay_")) return { gatewayPaymentId: contains(search) };
  if (search.startsWith("order_")) return { paymentIntent: contains(search) };
  if (email && search.includes("@")) {
    return { user: { email: contains(search) } };
  }
  const amountPaise = searchAmountPaise(search);
  if (amountPaise !== null) return { amountPaise };
  return {
    OR: [
      ...byRowId(search),
      { paymentIntent: contains(search) },
      { gatewayPaymentId: contains(search) },
      ...(email ? [{ user: { email: contains(search) } }] : []),
    ],
  };
}

export function refundSearchWhere(raw: string): Prisma.RefundWhereInput {
  const search = raw.trim();
  if (search.startsWith("rfnd_")) return { refundId: contains(search) };
  const amountPaise = searchAmountPaise(search);
  if (amountPaise !== null) return { amountPaise };
  return {
    OR: [
      ...byRowId(search),
      { refundId: contains(search) },
      { payment: paymentSearchWhere(search) },
    ],
  };
}

export function disputeSearchWhere(
  raw: string,
  options: { email?: boolean } = {},
): Prisma.DisputeWhereInput {
  const search = raw.trim();
  if (search.startsWith("disp_")) return { disputeId: contains(search) };
  const amountPaise = searchAmountPaise(search);
  if (amountPaise !== null) return { amountPaise };
  return {
    OR: [
      ...byRowId(search),
      { disputeId: contains(search) },
      { payment: paymentSearchWhere(search, options) },
    ],
  };
}
