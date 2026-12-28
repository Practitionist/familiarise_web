/** How one payee's earning divides over the tranches it is paid in. Pure. */
import type { MentorshipTranches } from "@/lib/booking/entitlement";
import { prorate } from "@/lib/payments/utils/money";

/** One tranche per session, as a class seat is paid. */
export const sessionTranches = (total: number): MentorshipTranches => ({
  capacity: 1,
  count: total,
  total,
  capacityOf: () => 1,
});

export interface ShareAmounts {
  gross: number;
  fee: number;
  share: number;
}

/** One payee's amounts over the tranches, every floored paisa on tranche 0 so the sum is exact. */
export function amountsPerTranche(
  tranches: MentorshipTranches,
  whole: ShareAmounts,
): ShareAmounts[] {
  const part = (paise: number, k: number) =>
    prorate(paise, tranches.capacityOf(k), tranches.total);
  const tail = Array.from({ length: tranches.count - 1 }, (_, i) => ({
    gross: part(whole.gross, i + 1),
    fee: part(whole.fee, i + 1),
    share: part(whole.share, i + 1),
  }));
  const rest = (key: keyof ShareAmounts) =>
    whole[key] - tail.reduce((sum, t) => sum + t[key], 0);
  return [
    { gross: rest("gross"), fee: rest("fee"), share: rest("share") },
    ...tail,
  ];
}
