"use client";

/**
 * The back office's licence form: sets up an organisation's licence, or changes
 * the fee of the one in force. A change invoices the days already used, so the
 * server's figure is shown and sent back before it is saved.
 */
import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { z } from "zod";

import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  ResponsiveModal,
  ResponsiveModalContent,
  ResponsiveModalFooter,
  ResponsiveModalHeader,
  ResponsiveModalTitle,
} from "@/components/ui/responsive-modal";
import { dayStart, rupees, todayKey } from "@/lib/dashboard/org-commerce/days";
import { errorMessageFromBody } from "@/lib/fetch-helpers";

const billRefusal = z.object({
  code: z.literal("LICENCE_BILL_CHANGED"),
  licenceBill: z.object({ totalPaise: z.number() }),
});

const SELECT =
  "h-10 w-full rounded-md border border-input bg-background px-3 text-sm";

const BLANK = {
  model: "FLAT_FEE",
  cycle: "ANNUAL",
  fee: "",
  to: "",
  days: "30",
  autoRenew: false,
  po: "",
  reason: "",
};

export function OrgLicenceDialog({
  orgId,
  changing,
  requiresPO,
  purchaseOrders,
  onClose,
}: Readonly<{
  orgId: string;
  /** A licence is in force, so only its fee can change. */
  changing: boolean;
  requiresPO: boolean;
  purchaseOrders: { id: string; poNumber: string }[];
  onClose: () => void;
}>) {
  const router = useRouter();
  const [form, setForm] = useState(() => ({ ...BLANK, from: todayKey() }));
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
      const res = await fetch(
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
              ...(form.po && { purchaseOrderId: form.po }),
            },
            ...(billPaise !== null && { licenceBillPaise: billPaise }),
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

  const select = (
    id: string,
    label: string,
    value: string,
    onChange: (value: string) => void,
    options: [string, string][],
  ) => (
    <div className="space-y-2">
      <Label htmlFor={id}>{label}</Label>
      <select
        id={id}
        className={SELECT}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      >
        {options.map(([option, text]) => (
          <option key={option} value={option}>
            {text}
          </option>
        ))}
      </select>
    </div>
  );
  const field = (
    id: string,
    label: string,
    key: "fee" | "from" | "to" | "days" | "reason",
    type = "text",
  ) => (
    <div className="space-y-2">
      <Label htmlFor={id}>{label}</Label>
      <Input
        id={id}
        type={type}
        value={form[key]}
        onChange={(e) => set({ [key]: e.target.value })}
      />
    </div>
  );

  return (
    <ResponsiveModal open onOpenChange={(open) => !open && onClose()}>
      <ResponsiveModalContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
        <form onSubmit={(e) => void submit(e)} className="space-y-4" noValidate>
          <ResponsiveModalHeader>
            <ResponsiveModalTitle>
              {changing ? "Change the licence fee" : "Set up a licence"}
            </ResponsiveModalTitle>
          </ResponsiveModalHeader>
          {select(
            "lic-model",
            "Charged",
            form.model,
            (model) => set({ model }),
            [
              ["FLAT_FEE", "One fee for everyone"],
              ["PER_SEAT", "A fee for each person"],
            ],
          )}
          {field("lic-fee", "Fee in rupees, before GST", "fee", "number")}
          {select("lic-cycle", "Paid", form.cycle, (cycle) => set({ cycle }), [
            ["ANNUAL", "Every year"],
            ["QUARTERLY", "Every three months"],
            ["MONTHLY", "Every month"],
          ])}
          {!changing && (
            <>
              {field("lic-from", "Starts", "from", "date")}
              {field("lic-to", "Ends (optional)", "to", "date")}
              {field("lic-days", "Days to pay an invoice", "days", "number")}
              <div className="flex items-center gap-2">
                <Checkbox
                  id="lic-renew"
                  checked={form.autoRenew}
                  onCheckedChange={(v) => set({ autoRenew: v === true })}
                />
                <Label htmlFor="lic-renew">Renews by itself when it ends</Label>
              </div>
            </>
          )}
          {purchaseOrders.length > 0 &&
            select(
              "lic-po",
              requiresPO ? "Purchase order" : "Purchase order (optional)",
              form.po,
              (po) => set({ po }),
              [
                ["", changing ? "Keep the current one" : "None"],
                ...purchaseOrders.map((o): [string, string] => [
                  o.id,
                  o.poNumber,
                ]),
              ],
            )}
          {field("lic-reason", "Reason", "reason")}
          {billPaise !== null && (
            <p role="alert" className="text-sm font-medium">
              The days already used will be invoiced now: {rupees(billPaise)},
              GST included. Press again to confirm.
            </p>
          )}
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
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
