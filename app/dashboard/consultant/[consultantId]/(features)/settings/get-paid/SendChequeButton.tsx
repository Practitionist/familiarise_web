"use client";

import { Button } from "@/components/ui/button";
import {
  CreateTicketDialog,
  type CreateTicketDefaults,
} from "@/components/dashboard/shared/support/CreateTicketDialog";
import { caseKeyOf } from "@/lib/support/case-key";

/**
 * The support case the cheque or statement goes to: a personal case (the account scope) naming
 * the payout account, prefilled in the existing intake; the request page takes the upload.
 */
export function chequeCaseDefaults(
  accountId: string,
  accountLabel: string,
): CreateTicketDefaults {
  return {
    issueType: "PAN_CARD_MISMATCH",
    title: `Payout account name check: ${accountLabel}`,
    description: `The name on my payout account ${accountLabel} doesn't match the name on my PAN. I will attach a cancelled cheque or bank statement for this account to this case.\n\nPayout account reference: ${accountId}`,
  };
}

export function SendChequeButton({
  accountId,
  accountLabel,
}: Readonly<{ accountId: string; accountLabel: string }>) {
  return (
    <CreateTicketDialog
      trigger={
        <Button variant="outline" size="sm">
          Send a cancelled cheque
        </Button>
      }
      defaults={chequeCaseDefaults(accountId, accountLabel)}
      requestHref={(id) =>
        `/dashboard/support/${caseKeyOf({ kind: "case", id })}`
      }
    />
  );
}
