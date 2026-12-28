"use client";

import Link from "next/link";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import {
  Facts,
  rupees,
} from "@/components/dashboard/backoffice/money/money-parts";
import { useDoor } from "@/components/dashboard/backoffice/money/ops-door";
import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import {
  ResponsiveModal,
  ResponsiveModalContent,
  ResponsiveModalDescription,
  ResponsiveModalHeader,
  ResponsiveModalTitle,
} from "@/components/ui/responsive-modal";
import { formatPerson } from "@/lib/backoffice/person";
import { OperatorTime } from "@/lib/time/operator-time";

import {
  CREDIT_SOURCE_LABEL,
  CREDITS_QUERY_KEY,
  deriveCreditState,
  type ReferralCreditItem,
} from "./referral-shared";

type CreditDialogProps = Readonly<{
  credit: ReferralCreditItem;
  onClose: () => void;
}>;

/** Admin only: takes back what is left of a credit; what they spent stays spent. */
export function ReverseCreditDialog({ credit, onClose }: CreditDialogProps) {
  const door = useDoor([CREDITS_QUERY_KEY]);
  const left = rupees(credit.remainingAmountPaise);
  return (
    <ConfirmDialog
      open
      wide
      tone="destructive"
      onOpenChange={(open) => !open && onClose()}
      title={`Take back ${left} of credit?`}
      confirmLabel={`Take back ${left}`}
      requireReason={{ placeholder: "For example: given twice by mistake" }}
      warning="They lose it at once, and it can’t be put back. You would have to give new credit."
      onConfirm={async ({ reason }) => {
        await door(
          `/api/admin/referrals/credits/${credit.id}/reverse`,
          { reason },
          "Credit taken back",
        );
      }}
    >
      <Facts
        items={[
          ["From", formatPerson(credit.user).primary, credit.user.email],
          ["They were given", rupees(credit.amountPaise)],
          [
            "Already spent",
            `${rupees(credit.usedAmountPaise)}, which stays spent`,
          ],
          ["We take back", left],
        ]}
      />
    </ConfirmDialog>
  );
}

/** One credit in full, with the payments it was spent on. */
export function CreditDetailDialog({ credit, onClose }: CreditDialogProps) {
  const { basePath } = useBackofficeCapability();
  return (
    <ResponsiveModal open onOpenChange={(open) => !open && onClose()}>
      <ResponsiveModalContent className="max-h-[85dvh] overflow-y-auto sm:max-w-lg">
        <ResponsiveModalHeader className="text-left">
          <ResponsiveModalTitle>
            {rupees(credit.amountPaise)} of credit
          </ResponsiveModalTitle>
          <ResponsiveModalDescription>
            {formatPerson(credit.user).primary}
            {credit.user.email && `, ${credit.user.email}`}
          </ResponsiveModalDescription>
        </ResponsiveModalHeader>
        <div className="space-y-5 pb-4">
          <Facts
            items={[
              [
                "State",
                <StatusBadge key="state" {...deriveCreditState(credit)} />,
              ],
              ["Why they have it", CREDIT_SOURCE_LABEL[credit.source]],
              credit.reason !== null && ["What was written", credit.reason],
              ["Spent", rupees(credit.usedAmountPaise)],
              ["Left", rupees(credit.remainingAmountPaise)],
              ["Given", <OperatorTime key="at" value={credit.createdAt} />],
              [
                "Until",
                credit.expiresAt ? (
                  <OperatorTime key="until" value={credit.expiresAt} />
                ) : (
                  "No end date"
                ),
              ],
              credit.reversedAt !== null && [
                "Taken back",
                <OperatorTime key="back" value={credit.reversedAt} />,
                credit.reversedReason,
              ],
            ]}
          />
          <div className="space-y-2">
            <h3 className="text-sm font-semibold">Spent on</h3>
            {credit.usages.length === 0 ? (
              <p className="text-sm text-muted-foreground">Nothing yet.</p>
            ) : (
              <ul className="divide-y divide-border rounded-lg border border-border">
                {credit.usages.map((usage) => (
                  <li
                    key={usage.id}
                    className="flex items-center justify-between gap-4 px-4 py-2.5 text-sm sm:px-5"
                  >
                    <Link
                      href={`${basePath}/payments/${usage.paymentId}`}
                      className="font-medium underline underline-offset-4"
                    >
                      A payment on{" "}
                      <OperatorTime value={usage.createdAt} kind="date" />
                    </Link>
                    <span className="text-right tabular-nums">
                      {rupees(usage.amountPaise)}
                      {usage.restoredAmountPaise > 0 && (
                        <span className="block text-xs text-muted-foreground">
                          {rupees(usage.restoredAmountPaise)} given back
                        </span>
                      )}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      </ResponsiveModalContent>
    </ResponsiveModal>
  );
}
