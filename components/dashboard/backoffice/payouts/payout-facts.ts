import type { PayoutDetail } from "@/lib/backoffice/payout-detail-schema";

export const payoutQueryKey = (payoutId: string) =>
  ["operator-payout", payoutId] as const;

/** "HDFC Bank, ends in 2210": the account the payout was made for, never its full number. */
export function accountLine(account: PayoutDetail["account"]): string {
  if (!account) return "an account that has since been removed";
  if (account.upiId) return `the UPI address ${account.upiId}`;
  const bank = account.bankName ?? "their bank account";
  return account.last4 ? `${bank}, ends in ${account.last4}` : bank;
}
