import { transformTopicsToStrings } from "@/lib/topics";
import { withSettlementCurrency } from "@/lib/payments/settlement-currency";

/** A 1:1 plan row as every plan route returns it: topics as names, and its price's currency. */
export function planJson<T extends { topics?: { name: string }[] }>(plan: T) {
  return withSettlementCurrency(transformTopicsToStrings(plan));
}
