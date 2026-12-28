"use client";

/**
 * The back office's licence form: sets up an organisation's licence, or changes
 * the fee of the one in force. A change invoices the days already used, so the
 * server's figure is shown and sent back before it is saved.
 */
import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { z } from "zod";

import {
  Choice,
  SelectField,
  TextField,
  Tick,
  TwoFields,
} from "@/components/dashboard/form/fields";
import { Note } from "@/components/dashboard/form/parts";
import { Button } from "@/components/ui/button";
import {
  ResponsiveModal,
  ResponsiveModalContent,
  ResponsiveModalDescription,
  ResponsiveModalFooter,
  ResponsiveModalHeader,
  ResponsiveModalTitle,
} from "@/components/ui/responsive-modal";
import { fetchWithReauth } from "@/lib/auth/reauth-client";
import { dayStart, rupees, todayKey } from "@/lib/dashboard/org-commerce/days";
import { errorMessageFromBody } from "@/lib/fetch-helpers";

const billRefusal = z.object({
  code: z.literal("LICENCE_BILL_CHANGED"),
  licenceBill: z.object({ totalPaise: z.number() }),
});

/** A select's value may not be empty, so "none chosen" has its own. */
const NO_ORDER = "none";

const BLANK = {
  model: "FLAT_FEE",
  cycle: "ANNUAL",
  fee: "",
  to: "",
  days: "30",
  autoRenew: false,
  po: NO_ORDER,
  reason: "",
};

export function OrgLicenceDialog({
  orgId,
  current,
  requiresPO,
  purchaseOrders,
  onClose,
}: Readonly<{
  orgId: string;
  /** The licence in force, whose fee is all that can change; null to set one up. */
  current: {
    contractId: string;
    model: string;
    cycle: string;
    feePaise: number | null;
  } | null;
  requiresPO: boolean;
  purchaseOrders: { id: string; poNumber: string }[];
  onClose: () => void;
}>) {
  const router = useRouter();
  // As opened: a page refresh must not swap the licence under a filled form.
  const [seen] = useState(current);
  const changing = seen !== null;
  const [form, setForm] = useState(() => ({
    ...BLANK,
    from: todayKey(),
    // A change starts from the terms in force, so nothing switches by accident.
    ...(seen && {
      model: seen.model,
      cycle: seen.cycle,
      fee: seen.feePaise === null ? "" : String(seen.feePaise / 100),
    }),
  }));
  const [billPaise, setBillPaise] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const set = (change: Partial<typeof form>) => {
    setForm((now) => ({ ...now, ...change }));
    setBillPaise(null);
    setError(null);
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const feePaise = Math.round(Number(form.fee) * 100);
    if (!Number.isSafeInteger(feePaise) || feePaise <= 0) {
      return setError("Enter the fee as an amount above zero.");
    }
    const from = dayStart(form.from);
    const to = form.to ? dayStart(form.to) : null;
    if (!changing && (!from || (form.to && !to))) {
      return setError("Choose the day it starts.");
    }
    if (form.reason.trim().length < 5) {
      return setError("Give a reason of at least 5 characters.");
    }
    setPending(true);
    setError(null);
    try {
      const res = await fetchWithReauth(
        `/api/admin/organizations/${orgId}/billing-account`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            licence: {
              model: form.model,
              cycle: form.cycle,
              feePaise,
              ...(!changing && {
                effectiveFrom: from?.toISOString(),
                effectiveTo: to?.toISOString() ?? null,
                paymentTermsDays: Number(form.days),
                autoRenew: form.autoRenew,
              }),
              ...(form.po !== NO_ORDER && { purchaseOrderId: form.po }),
            },
            ...(billPaise !== null && { licenceBillPaise: billPaise }),
            expectedContractId: seen?.contractId ?? null,
            reason: form.reason.trim(),
          }),
        },
      );
      const body: unknown = await res.json().catch(() => ({}));
      const bill = billRefusal.safeParse(body);
      if (bill.success) {
        setBillPaise(bill.data.licenceBill.totalPaise);
        return;
      }
      if (!res.ok) {
        setError(errorMessageFromBody(body, "Couldn’t save the licence"));
        // The page behind shows the licence as it now stands.
        if (res.status === 409) router.refresh();
        return;
      }
      onClose();
      router.refresh();
    } catch {
      setError("Couldn’t save the licence. Check your connection and retry.");
    } finally {
      setPending(false);
    }
  };

  const feeLabel =
    form.model === "PER_SEAT"
      ? "Fee for each person, before GST"
      : "Fee, before GST";

  return (
    <ResponsiveModal open onOpenChange={(open) => !open && onClose()}>
      <ResponsiveModalContent className="max-h-[90dvh] overflow-y-auto sm:max-w-xl">
        <form onSubmit={(e) => void submit(e)} className="space-y-4" noValidate>
          <ResponsiveModalHeader className="text-left">
            <ResponsiveModalTitle>
              {changing ? "Change the licence fee" : "Set up a licence"}
            </ResponsiveModalTitle>
            <ResponsiveModalDescription>
              {changing
                ? "The new fee starts today. Days already used are invoiced at the old fee."
                : "The fee is invoiced after each period, with GST."}
            </ResponsiveModalDescription>
          </ResponsiveModalHeader>
          <Choice
            legend="How is it charged?"
            value={form.model}
            onChange={(model) => set({ model })}
            options={[
              { value: "FLAT_FEE", title: "One fee for everyone" },
              { value: "PER_SEAT", title: "A fee for each person" },
            ]}
          />
          <TwoFields>
            <TextField
              label={feeLabel}
              prefix="₹"
              type="number"
              value={form.fee}
              onChange={(fee) => set({ fee })}
            />
            <SelectField
              label="Paid"
              value={form.cycle}
              onChange={(cycle) => set({ cycle })}
              options={[
                { value: "ANNUAL", label: "Every year" },
                { value: "QUARTERLY", label: "Every three months" },
                { value: "MONTHLY", label: "Every month" },
              ]}
            />
          </TwoFields>
          {!changing && (
            <>
              <TwoFields>
                <TextField
                  label="Starts"
                  type="date"
                  value={form.from}
                  onChange={(from) => set({ from })}
                />
                <TextField
                  label="Ends"
                  optional
                  type="date"
                  value={form.to}
                  onChange={(to) => set({ to })}
                />
              </TwoFields>
              <TextField
                label="Days to pay an invoice"
                type="number"
                hint="Between 1 and 120."
                value={form.days}
                onChange={(days) => set({ days })}
              />
              <Tick
                label="Renew by itself when it ends"
                checked={form.autoRenew}
                onChange={(autoRenew) => set({ autoRenew })}
              />
            </>
          )}
          {purchaseOrders.length > 0 && (
            <SelectField
              label="Purchase order"
              optional={!requiresPO}
              value={form.po}
              onChange={(po) => set({ po })}
              options={[
                {
                  value: NO_ORDER,
                  label: changing ? "Keep the current one" : "None",
                },
                ...purchaseOrders.map((o) => ({
                  value: o.id,
                  label: o.poNumber,
                })),
              ]}
            />
          )}
          <TextField
            label="Reason"
            hint="Saved with the change, for our own records."
            value={form.reason}
            onChange={(reason) => set({ reason })}
          />
          {billPaise !== null && (
            <Note>
              The days already used will be invoiced now: {rupees(billPaise)},
              GST included. Press again to confirm.
            </Note>
          )}
          {error && <Note tone="error">{error}</Note>}
          <ResponsiveModalFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={pending}>
              {billPaise === null ? "Save licence" : "Invoice and save"}
            </Button>
          </ResponsiveModalFooter>
        </form>
      </ResponsiveModalContent>
    </ResponsiveModal>
  );
}
