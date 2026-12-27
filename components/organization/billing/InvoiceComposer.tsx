"use client";

import { useQueryClient } from "@tanstack/react-query";
import { Plus, Trash2 } from "lucide-react";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  ResponsiveModal,
  ResponsiveModalContent,
  ResponsiveModalFooter,
  ResponsiveModalHeader,
  ResponsiveModalTitle,
} from "@/components/ui/responsive-modal";
import { dayStart } from "@/lib/dashboard/org-commerce/days";
import { errorMessageFromBody } from "@/lib/fetch-helpers";
import { toOperatorWallTime } from "@/lib/time/operator-zone";
import { fetchWithReauth } from "@/lib/auth/reauth-client";

type LineItem = {
  key: string;
  description: string;
  quantity: number;
  unitPrice: string;
};

// #1527 review — a stable key per row so removing a middle row doesn't
// misattribute focus/DOM state to the wrong input (Sonar S6479).
let lineItemSeq = 0;
function makeEmptyLine(): LineItem {
  lineItemSeq += 1;
  return {
    key: `line-${lineItemSeq}`,
    description: "",
    quantity: 1,
    unitPrice: "",
  };
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** The terms-default due instant and the India date the picker shows for it. */
function defaultInvoiceDue(paymentTermsDays: number): {
  at: Date;
  day: string;
} {
  const at = new Date(Date.now() + paymentTermsDays * DAY_MS);
  return { at, day: toOperatorWallTime(at).slice(0, 10) };
}

/** An untouched (or cleared) field sends the terms-default instant at submit; an edited date is sent as typed. */
function invoiceDueDateBody(
  picked: string,
  edited: boolean,
  paymentTermsDays: number,
): string {
  return edited && picked
    ? picked
    : defaultInvoiceDue(paymentTermsDays).at.toISOString();
}

const NO_DAYS = { from: "", last: "" };

/** The licence days an invoice names, as the request takes them; null when half given. */
function licenceDaysBody(
  contractId: string | undefined,
  { from, last }: typeof NO_DAYS,
) {
  if (!contractId || (!from && !last)) return {};
  const start = dayStart(from);
  const lastStart = dayStart(last);
  if (!start || !lastStart || lastStart < start) return null;
  return {
    contractId,
    billingCycleStart: start.toISOString(),
    // The end day of a billed period is not one of its days.
    billingCycleEnd: new Date(lastStart.getTime() + DAY_MS).toISOString(),
  };
}

/**
 * The back-office manual invoice composer: ops issue the invoice an org
 * requested through the audited admin door, with a required reason.
 */
export function InvoiceComposer({
  orgId,
  paymentTermsDays,
  licenceContractId,
  suspended = false,
  open,
  onOpenChange,
}: Readonly<{
  orgId: string;
  /** The contract a licence is on; its days can then be named on the invoice. */
  licenceContractId?: string;
  /** Suspended, it is invoiced only for licence days it has used. */
  suspended?: boolean;
  /** The org's own terms; the due date starts this many days after today. */
  paymentTermsDays: number;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}>) {
  const queryClient = useQueryClient();
  const [lineItems, setLineItems] = useState<LineItem[]>([makeEmptyLine()]);
  const [dueDate, setDueDate] = useState(
    () => defaultInvoiceDue(paymentTermsDays).day,
  );
  const [dueEdited, setDueEdited] = useState(false);
  const [reason, setReason] = useState("");
  const [days, setDays] = useState(NO_DAYS);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  const setLine = (i: number, patch: Partial<LineItem>) =>
    setLineItems((prev) =>
      prev.map((li, j) => (j === i ? { ...li, ...patch } : li)),
    );

  async function createInvoice() {
    setError(null);
    // #1527 review — quantity/unitPrice are free-typed; clamp and validate
    // before the POST rather than letting a negative or NaN value through.
    const items = lineItems
      .filter((li) => li.description.trim())
      .map((li) => ({
        description: li.description.trim(),
        quantity: Math.max(1, Math.trunc(li.quantity) || 1),
        unitPrice: Math.round(Number.parseFloat(li.unitPrice || "0") * 100),
      }));
    if (items.length === 0) {
      setError("Add at least one line item.");
      return;
    }
    if (
      items.some((it) => !Number.isFinite(it.unitPrice) || it.unitPrice < 0)
    ) {
      setError("Enter a valid, non-negative price for every line item.");
      return;
    }
    if (reason.trim().length < 5) {
      setError("Give a reason of at least 5 characters.");
      return;
    }
    const licenceDays = licenceDaysBody(licenceContractId, days);
    if (!licenceDays) {
      setError("Give both licence days, the last on or after the first.");
      return;
    }
    if (suspended && !("contractId" in licenceDays)) {
      setError(
        licenceContractId
          ? "This organisation is suspended, so give the first and last licence day."
          : "This organisation is suspended and has no licence, so it can’t be invoiced.",
      );
      return;
    }
    setPending(true);
    try {
      const res = await fetchWithReauth(
        `/api/admin/organizations/${orgId}/invoices`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            items,
            ...licenceDays,
            dueDate: invoiceDueDateBody(dueDate, dueEdited, paymentTermsDays),
            issueImmediately: true,
            reason: reason.trim(),
          }),
        },
      );
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(errorMessageFromBody(body, "Failed to create invoice"));
        return;
      }
      void queryClient.invalidateQueries({
        queryKey: ["org-billing-invoices", orgId],
      });
      setLineItems([makeEmptyLine()]);
      setDueDate(defaultInvoiceDue(paymentTermsDays).day);
      setDueEdited(false);
      setReason("");
      setDays(NO_DAYS);
      onOpenChange(false);
    } catch {
      // #1527 review — the fetch itself (network failure) had no catch, so it
      // surfaced as an unhandled rejection instead of the modal's error state.
      setError("Failed to create invoice. Check your connection and retry.");
    } finally {
      setPending(false);
    }
  }

  return (
    <ResponsiveModal open={open} onOpenChange={onOpenChange}>
      <ResponsiveModalContent className="sm:max-w-lg">
        <ResponsiveModalHeader>
          <ResponsiveModalTitle>Create manual invoice</ResponsiveModalTitle>
        </ResponsiveModalHeader>
        <div className="space-y-4">
          <div className="space-y-2">
            <Label>Line items</Label>
            {lineItems.map((li, i) => (
              <div key={li.key} className="flex flex-wrap items-end gap-2">
                <label className="min-w-0 basis-full space-y-1 text-xs text-muted-foreground sm:flex-1 sm:basis-0">
                  Description
                  <Input
                    value={li.description}
                    onChange={(e) =>
                      setLine(i, { description: e.target.value })
                    }
                  />
                </label>
                <label className="w-20 space-y-1 text-xs text-muted-foreground">
                  Quantity
                  <Input
                    type="number"
                    min={1}
                    value={li.quantity}
                    onChange={(e) =>
                      setLine(i, {
                        quantity: Number.parseInt(e.target.value) || 1,
                      })
                    }
                  />
                </label>
                <label className="min-w-0 flex-1 space-y-1 text-xs text-muted-foreground sm:w-36 sm:flex-none">
                  Unit price in rupees
                  <Input
                    type="number"
                    min={0}
                    step="0.01"
                    value={li.unitPrice}
                    onChange={(e) => setLine(i, { unitPrice: e.target.value })}
                  />
                </label>
                {lineItems.length > 1 && (
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label="Remove line"
                    onClick={() =>
                      setLineItems(lineItems.filter((_, j) => j !== i))
                    }
                  >
                    <Trash2 className="h-4 w-4" />
                  </Button>
                )}
              </div>
            ))}
            <Button
              variant="outline"
              size="sm"
              onClick={() => setLineItems([...lineItems, makeEmptyLine()])}
            >
              <Plus className="mr-1 h-4 w-4" /> Add line
            </Button>
          </div>
          <div className="space-y-2">
            <Label htmlFor="inv-due">Due date (Net {paymentTermsDays})</Label>
            <Input
              id="inv-due"
              type="date"
              value={dueDate}
              onChange={(e) => {
                setDueDate(e.target.value);
                setDueEdited(true);
              }}
            />
          </div>
          {licenceContractId && (
            <fieldset className="space-y-2">
              <legend className="text-sm font-medium">
                Licence days this invoice bills
              </legend>
              <div className="grid gap-2 sm:grid-cols-2">
                <div className="min-w-0 space-y-1">
                  <Label htmlFor="inv-from">First licence day</Label>
                  <Input
                    id="inv-from"
                    type="date"
                    value={days.from}
                    onChange={(e) => setDays({ ...days, from: e.target.value })}
                  />
                </div>
                <div className="min-w-0 space-y-1">
                  <Label htmlFor="inv-last">Last licence day</Label>
                  <Input
                    id="inv-last"
                    type="date"
                    value={days.last}
                    onChange={(e) => setDays({ ...days, last: e.target.value })}
                  />
                </div>
              </div>
              <p className="text-xs text-muted-foreground">
                {suspended
                  ? "This organisation is suspended, so it can only be invoiced for licence days it has used, up to today."
                  : "Fill these when this invoice is the licence fee, so it isn’t billed again. Leave them empty for anything else."}
              </p>
            </fieldset>
          )}
          <div className="space-y-2">
            <Label htmlFor="inv-reason">Reason</Label>
            <Input
              id="inv-reason"
              placeholder="Why ops is raising this invoice"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
            />
            <p className="text-xs text-muted-foreground">
              Issued immediately; the organisation sees it as soon as you
              confirm.
            </p>
          </div>
          {error && <p className="text-sm text-destructive">{error}</p>}
        </div>
        <ResponsiveModalFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button onClick={createInvoice} disabled={pending}>
            Issue invoice
          </Button>
        </ResponsiveModalFooter>
      </ResponsiveModalContent>
    </ResponsiveModal>
  );
}
