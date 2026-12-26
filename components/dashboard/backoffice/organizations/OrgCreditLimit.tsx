"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { callOpsDoor } from "@/components/dashboard/backoffice/money/ops-door";
import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { TextField } from "@/components/dashboard/form/fields";
import { Panel } from "@/components/dashboard/Panel";
import { Button } from "@/components/ui/button";
import type { OrgDetail } from "@/lib/backoffice/org-detail";
import { paiseToRupees, rupeesToPaise } from "@/lib/backoffice/rupees";
import { formatCurrencyAmount } from "@/utils/formatting";

/**
 * The most an organisation may owe on invoice before bookings stop, with the
 * admin's door to change it. Empty means no limit.
 */
export function OrgCreditLimit({ org }: Readonly<{ org: OrgDetail }>) {
  const { can } = useBackofficeCapability();
  const router = useRouter();
  const account = org.billingAccount;
  const limit = account?.creditLimitPaise ?? null;
  const [amount, setAmount] = useState("");
  if (!account) return null;

  const words =
    limit === null ? "No limit" : formatCurrencyAmount(limit, account.currency);

  return (
    <Panel title="Most it can owe us">
      <div className="space-y-1 px-4 py-3 sm:px-5">
        <p className="text-xl font-semibold tabular-nums">{words}</p>
        <p className="text-[13px] text-muted-foreground">
          Bookings on invoice stop above this.
        </p>
      </div>
      {can("invoices.manage") && (
        <div className="flex justify-end border-t border-border px-4 py-3 sm:px-5">
          <ConfirmDialog
            trigger={
              <Button
                variant="outline"
                className="min-h-10"
                onClick={() =>
                  setAmount(limit === null ? "" : paiseToRupees(limit))
                }
              >
                Change
              </Button>
            }
            title={`How much can ${org.name} owe us?`}
            description={`The limit now: ${words.toLowerCase()}.`}
            confirmLabel="Save"
            requireReason={{ label: "Why" }}
            onConfirm={async ({ reason }) => {
              const paise = amount.trim() ? rupeesToPaise(amount) : null;
              if (amount.trim() && paise === null) {
                throw new Error(
                  "Enter an amount in rupees, or leave it empty.",
                );
              }
              await callOpsDoor(
                `/api/admin/organizations/${org.id}/billing-account`,
                { creditLimitPaise: paise, reason },
                "PATCH",
              );
              router.refresh();
            }}
          >
            <TextField
              label="The most it can owe"
              prefix="₹"
              value={amount}
              onChange={setAmount}
              hint="Leave it empty for no limit."
            />
          </ConfirmDialog>
        </div>
      )}
    </Panel>
  );
}
