/** How a seller's product reads in their own lists: its status and its price. Pure. */

import type { DigitalProductStatus } from "@prisma/client";

import type { Tone } from "@/lib/ui/tone";
import { formatCurrencyAmountDroppingZeroFraction } from "@/utils/formatting";

export const SELLER_PRODUCT_STATES = [
  "Published",
  "Draft",
  "Off sale",
  "Taken down",
] as const;

export function sellerProductStatus(product: {
  status: DigitalProductStatus;
  takenDownAt: Date | string | null;
}): { label: (typeof SELLER_PRODUCT_STATES)[number]; tone: Tone } {
  if (product.takenDownAt) return { label: "Taken down", tone: "critical" };
  if (product.status === "PUBLISHED") {
    return { label: "Published", tone: "success" };
  }
  if (product.status === "ARCHIVED") {
    return { label: "Off sale", tone: "neutral" };
  }
  return { label: "Draft", tone: "neutral" };
}

export const sellerPrice = (pricePaise: number) =>
  pricePaise === 0
    ? "Free"
    : formatCurrencyAmountDroppingZeroFraction(pricePaise, "INR");

export const countOf = (n: number, one: string, many = `${one}s`) =>
  `${n} ${n === 1 ? one : many}`;
