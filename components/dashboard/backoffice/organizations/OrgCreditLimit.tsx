"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { callOpsDoor } from "@/components/dashboard/backoffice/money/ops-door";
import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { Choice, TextField } from "@/components/dashboard/form/fields";
import { Panel } from "@/components/dashboard/Panel";
import { Button } from "@/components/ui/button";
import type { OrgDetail } from "@/lib/backoffice/org-detail";
import { paiseToRupees, rupeesToPaise } from "@/lib/backoffice/rupees";
import { formatCurrencyAmount } from "@/utils/formatting";

type LimitKind = "limit" | "none";

/**
 * The most an organisation billed by invoice may owe before new bookings stop,
 * with the admin's door to change it. Only invoice funding reads the limit
 * (checkout), so no other kind of account shows it. No limit is chosen outright:
 * an emptied amount never removes one.
 */
export function OrgCreditLimit({ org }: Readonly<{ org: OrgDetail }>) {
  const { can } = useBackofficeCapability();
  const router = useRouter();
  const account = org.billingAccount;
  const limit = account?.creditLimitPaise ?? null;
  const [kind, setKind] = useState<LimitKind>("none");
  const [amount, setAmount] = useState("");
  if (account?.fundingSource !== "INVOICE") return null;

  const words =
    limit === null ? "No limit" : formatCurrencyAmount(limit, account.currency);
  const start = () => {
    setKind(limit === null ? "none" : "limit");
    setAmount(limit === null ? "" : paiseToRupees(limit));
  };

  return (
    <Panel title="Most it can owe us">
      <div className="space-y-1 px-4 py-3 sm:px-5">
        <p className="text-xl font-semibold tabular-nums">{words}</p>
        <p className="text-[13px] text-muted-foreground">
          New bookings on invoice stop above this.
          {org.status !== "ACTIVE" &&
            " Until the organisation is verified, a starting limit also applies, and the lower of the two counts."}
        </p>
      </div>
      {can("invoices.manage") && (
        <div className="flex justify-end border-t border-border px-4 py-3 sm:px-5">
          <ConfirmDialog
            trigger={
              <Button variant="outline" className="min-h-10" onClick={start}>
                Change
              </Button>
            }
            title={`How much can ${org.name} owe us?`}
            description={`The limit now: ${words.toLowerCase()}.`}
            confirmLabel="Save"
            requireReason={{ label: "Why" }}
            onConfirm={async ({ reason }) => {
              const paise = kind === "limit" ? rupeesToPaise(amount) : null;
              if (kind === "limit" && paise === null) {
                throw new Error("Enter the limit as an amount in rupees.");
              }
              await callOpsDoor(
                `/api/admin/organizations/${org.id}/billing-account`,
                { creditLimitPaise: paise, reason },
                "PATCH",
              );
              router.refresh();
            }}
          >
            <Choice
              legend="Limit"
              value={kind}
              onChange={setKind}
              options={[
                {
                  value: "limit",
                  title: "A limit",
                  extra: (
                    <TextField
                      label="The most it can owe"
                      prefix="₹"
                      value={amount}
                      onChange={setAmount}
                    />
                  ),
                },
                {
                  value: "none",
                  title: "No limit",
                  detail: "Bookings are never stopped by what it owes.",
                },
              ]}
            />
          </ConfirmDialog>
        </div>
      )}
    </Panel>
  );
}
