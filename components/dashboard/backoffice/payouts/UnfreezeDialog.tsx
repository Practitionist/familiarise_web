"use client";

import { useDoor } from "@/components/dashboard/backoffice/money/ops-door";
import { Facts } from "@/components/dashboard/backoffice/money/money-parts";
import type { Line } from "@/components/dashboard/backoffice/record-parts";
import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";

/** The frozen payees, as the Bank accounts tab lists them. */
export const FROZEN_KEY = ["payout-frozen-payees"] as const;

/** Lifts one payee's freeze, for every account they have. */
export function UnfreezeDialog({
  payee,
  payeeId,
  name,
  account,
  facts,
  onSettled,
  onClose,
}: Readonly<{
  payee: "EXPERT" | "ORG";
  payeeId: string;
  name: string;
  /** Where their money goes, such as "HDFC Bank, ends in 4417"; null where the page does not hold it. */
  account: string | null;
  facts?: Line[];
  /** Runs after any answer, since a refusal can mean the freeze was lifted meanwhile. */
  onSettled?: () => void;
  onClose: () => void;
}>) {
  const door = useDoor([FROZEN_KEY]);
  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={`Unfreeze ${name}’s payouts?`}
      description="First speak to them, and check that the bank account is one they gave us."
      confirmLabel="Unfreeze"
      requireReason={{ label: "How you checked it was them" }}
      warning={`From the next payout run, money goes to ${account ?? "the account they have with us"}. If that account isn’t theirs, it can’t be got back from here.`}
      onConfirm={async ({ reason }) => {
        await door(
          "/api/admin/payout-accounts/unfreeze",
          { payee, payeeId, reason },
          `Payouts to ${name} can go again`,
        ).finally(onSettled);
      }}
    >
      {facts && <Facts items={facts} />}
    </ConfirmDialog>
  );
}
