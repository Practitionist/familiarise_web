/** How a dispute ended, as the buyer who raised it with their bank reads it. */
import type { DisputeStatus } from "@prisma/client";

import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";
import { formatCurrencyAmount } from "@/utils/formatting";

/** `takenPaise` is what the bank took from us for them, null while it has not said; undefined for a dispute not decided yet. */
export function disputeOutcomeWords(
  status: DisputeStatus,
  takenPaise: number | null,
): string | undefined {
  const back =
    takenPaise !== null && takenPaise > 0
      ? `gave you back ${formatCurrencyAmount(takenPaise, SETTLEMENT_CURRENCY)}`
      : null;
  switch (status) {
    case "WON":
      return "Your bank decided that your payment stands.";
    case "LOST":
      return back
        ? `Your bank decided in your favour and ${back}.`
        : "Your bank decided in your favour. We do not know yet how much it gave you back.";
    case "CHARGE_REFUNDED":
      return back
        ? `Your bank ${back}.`
        : "Your bank gave you money back. We do not know yet how much.";
    case "CLOSED":
    case "WARNING_CLOSED":
      if (back) return `Your bank closed the dispute and ${back}.`;
      return takenPaise === null
        ? "Your bank closed the dispute. We do not know yet whether it gave you money back."
        : "Your bank closed the dispute without giving money back, so your payment stands.";
    default:
      return undefined;
  }
}
