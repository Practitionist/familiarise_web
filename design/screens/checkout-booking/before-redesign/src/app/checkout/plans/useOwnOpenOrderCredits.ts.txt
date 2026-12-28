"use client";

import { skipToken, useQuery } from "@tanstack/react-query";
import { z } from "zod";

import type { CheckoutInput } from "@/schemas/checkout";

const ownOpenOrderSchema = z.object({
  paymentId: z.string().nullable(),
  heldCreditsPaise: z.number().int().nonnegative(),
});

/** The buyer's own open order for a checkout item, and the credit it holds. */
export async function readOwnOpenOrder(item: CheckoutInput) {
  const res = await fetch("/api/checkout/own-open-order", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(item),
    cache: "no-store",
  });
  if (!res.ok) throw new Error("Failed to read the open order");
  return ownOpenOrderSchema.parse(await res.json());
}

/**
 * Credit the buyer's own open order for this item holds; checkout counts it as available.
 * Loading and failure are reported apart from zero, so a failed lookup never reads as "nothing held".
 */
export function useOwnOpenOrderCredits(item: CheckoutInput | null): {
  heldCredits: number;
  isLoading: boolean;
  loadFailed: boolean;
} {
  const { data, isLoading, isError } = useQuery({
    queryKey: ["checkout-own-open-order", item],
    queryFn: item ? () => readOwnOpenOrder(item) : skipToken,
    select: (order) => order.heldCreditsPaise,
  });
  return { heldCredits: data ?? 0, isLoading, loadFailed: isError };
}
