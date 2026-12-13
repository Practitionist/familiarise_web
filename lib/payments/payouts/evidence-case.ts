/**
 * The support case an expert opens for a payout account's cheque or statement: its label and
 * its prefilled text, shared by the Get-paid page and the route that opens the case.
 */

import type { PayoutAccountNameCheck } from "@prisma/client";

/** The account fields its masked label reads. */
export interface LabelledAccount {
  accountType: string;
  upiId: string | null;
  ifscCode: string | null;
  accountNumberLast4: string | null;
}

/** `•••• 1234` for a bank account, `ab••@upi` for a UPI id — never the whole thing. */
export function maskedAccountLabel(account: LabelledAccount): string {
  if (account.accountType === "UPI" && account.upiId) {
    const [user, handle] = account.upiId.split("@");
    const handleSuffix = handle ? `@${handle}` : "";
    return `${user.slice(0, 2)}••••${handleSuffix}`;
  }
  const ifscSuffix = account.ifscCode ? ` · ${account.ifscCode}` : "";
  return `•••• ${account.accountNumberLast4 ?? "????"}${ifscSuffix}`;
}

/** A personal case naming the payout account; the request page takes the upload. */
export function chequeCaseDefaults(accountId: string, accountLabel: string) {
  return {
    issueType: "PAN_CARD_MISMATCH" as const,
    title: `Payout account name check: ${accountLabel}`,
    description: `The name on my payout account ${accountLabel} doesn't match the name on my PAN. I will attach a cancelled cheque or bank statement for this account to this case.\n\nPayout account reference: ${accountId}`,
  };
}

/** The name checks under which a cheque or statement helps an administrator decide. */
export const EVIDENCE_NAME_CHECKS: readonly PayoutAccountNameCheck[] = [
  "REFUSED",
  "NEEDS_REVIEW",
];
