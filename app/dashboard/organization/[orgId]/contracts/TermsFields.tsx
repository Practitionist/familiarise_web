"use client";

/** The fields of a contract's terms, for new, draft and renew. */
import { useQuery } from "@tanstack/react-query";

import {
  Choice,
  SelectField,
  TextField,
  TwoFields,
} from "@/components/dashboard/form/fields";
import { rupees, todayKey } from "@/lib/dashboard/org-commerce/days";
import { fetchActivePurchaseOrders, type Funding } from "./contract-api";
import type { Terms } from "./contract-form";
import { hasPaymentDays } from "./contract-words";

const NONE = "none";

export function TermsFields({
  orgId,
  terms,
  onChange,
  funding,
  requiresPO,
  startFixed = false,
}: Readonly<{
  orgId: string;
  terms: Terms;
  onChange: (change: Partial<Terms>) => void;
  funding: Funding | null;
  requiresPO: boolean;
  /** A replacement starts when it is saved, so its start is not a question. */
  startFixed?: boolean;
}>) {
  const orders = useQuery({
    queryKey: ["org-contracts", orgId, "purchase-orders"],
    queryFn: () => fetchActivePurchaseOrders(orgId),
  });
  const usable = (orders.data ?? []).filter(
    (o) => !o.validUntil || o.validUntil.slice(0, 10) >= todayKey(),
  );
  let poHint = "It’s printed on every invoice.";
  if (orders.isError) poHint = "Your purchase orders couldn’t be loaded.";
  else if (requiresPO) {
    poHint = "Your organisation needs one on every signed contract.";
  }

  return (
    <div className="space-y-4">
      <TwoFields>
        <TextField
          label="Starts"
          type="date"
          value={terms.from}
          disabled={startFixed}
          onChange={(from) => onChange({ from })}
        />
        <TextField
          label="Ends"
          optional
          type="date"
          hint="Leave empty if it has no end."
          value={terms.to}
          onChange={(to) => onChange({ to })}
        />
      </TwoFields>
      <TwoFields>
        {hasPaymentDays(funding) && (
          <TextField
            label="Days to pay an invoice"
            type="number"
            hint="Between 1 and 120."
            value={terms.days}
            onChange={(days) => onChange({ days })}
          />
        )}
        <SelectField
          label="Purchase order"
          optional={!requiresPO}
          hint={poHint}
          value={terms.po || NONE}
          onChange={(v) => onChange({ po: v === NONE ? "" : v })}
          options={[
            { value: NONE, label: "None" },
            ...usable.map((o) => ({
              value: o.id,
              label: `${o.poNumber}, ${rupees(o.remainingAmountPaise)} left`,
            })),
          ]}
        />
      </TwoFields>
    </div>
  );
}

const PAID = [
  { value: "ANNUAL", label: "Every year" },
  { value: "QUARTERLY", label: "Every three months" },
  { value: "MONTHLY", label: "Every month" },
];

export function LicenceFields({
  terms,
  onChange,
}: Readonly<{ terms: Terms; onChange: (change: Partial<Terms>) => void }>) {
  const fields = (label: string, value: string, key: "fee" | "rate") => (
    <TwoFields>
      <TextField
        label={label}
        prefix="₹"
        type="number"
        value={value}
        onChange={(v) => onChange({ [key]: v })}
      />
      <SelectField
        label="Paid"
        value={terms.cycle}
        onChange={(v) => {
          if (v === "ANNUAL" || v === "QUARTERLY" || v === "MONTHLY") {
            onChange({ cycle: v });
          }
        }}
        options={PAID}
      />
    </TwoFields>
  );
  return (
    <Choice
      legend="How the licence is charged"
      hideLegend
      value={terms.model}
      onChange={(model) => onChange({ model })}
      options={[
        {
          value: "FLAT_FEE",
          title: "One fee for everyone",
          extra: fields("Fee", terms.fee, "fee"),
        },
        {
          value: "PER_SEAT",
          title: "A fee for each person",
          extra: fields("Fee for each person", terms.rate, "rate"),
        },
      ]}
    />
  );
}
