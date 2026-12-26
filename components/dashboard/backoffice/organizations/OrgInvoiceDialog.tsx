"use client";

/**
 * One organisation invoice: download it, and for an admin note a bank
 * transfer, send a held draft, or cancel it. Every change asks why and for a
 * fresh sign-in at its own route.
 */
import { useState } from "react";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { callOpsDoor } from "@/components/dashboard/backoffice/money/ops-door";
import { Choice, TextField, TwoFields } from "@/components/dashboard/form/fields";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/hooks/use-toast";
import type { OrgInvoiceRow } from "@/lib/backoffice/org-detail-schemas";
import { rupeesToPaise } from "@/lib/backoffice/rupees";
import { orgInvoiceStatus } from "@/lib/labels/backoffice-labels";
import { formatCurrencyAmount } from "@/utils/formatting";

const UNPAID = new Set<OrgInvoiceRow["status"]>(["ISSUED", "OVERDUE"]);

type Action = "transfer" | "cancel";

export function OrgInvoiceDialog({
  orgId,
  orgName,
  invoice,
  onClose,
  onDone,
}: Readonly<{
  orgId: string;
  orgName: string;
  invoice: OrgInvoiceRow;
  onClose: () => void;
  onDone: () => void;
}>) {
  const { can } = useBackofficeCapability();
  const { toast } = useToast();
  const [action, setAction] = useState<Action | "">("");
  const [amount, setAmount] = useState("");
  const [receivedOn, setReceivedOn] = useState("");
  const [utr, setUtr] = useState("");
  const [mode, setMode] = useState<"REBILL" | "FORGIVE" | "">("");
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  const manage = can("invoices.manage");
  const unpaid = manage && UNPAID.has(invoice.status);
  const draft = manage && invoice.status === "DRAFT";
  const total = formatCurrencyAmount(invoice.totalPaise, invoice.currency);
  const paise = rupeesToPaise(amount);
  const reasonOk = reason.trim().length >= 5;

  const ready =
    reasonOk &&
    (draft ||
      (action === "cancel" && mode !== "") ||
      (action === "transfer" &&
        paise !== null &&
        paise > 0 &&
        receivedOn !== "" &&
        /^[A-Za-z0-9]{6,32}$/.test(utr.trim())));

  let submitLabel = "Choose what to do";
  let done = "Saved";
  if (draft) {
    submitLabel = "Send the invoice";
    done = "Invoice sent";
  } else if (action === "transfer") {
    submitLabel = "Save the bank transfer";
    done = "Bank transfer saved";
  } else if (action === "cancel") {
    submitLabel = "Cancel the invoice";
    done = "Invoice cancelled";
  }

  const save = async () => {
    if (!ready) return;
    setPending(true);
    setError(null);
    const base = `/api/admin/organizations/${orgId}/invoices/${invoice.id}`;
    const why = reason.trim();
    try {
      if (draft) {
        await callOpsDoor(`${base}/issue`, { reason: why });
      } else if (action === "cancel") {
        await callOpsDoor(`${base}/void`, { mode, reason: why });
      } else {
        await callOpsDoor(`${base}/payments`, {
          utr: utr.trim(),
          amountPaise: paise,
          receivedOn,
          reason: why,
        });
      }
      toast({ title: done });
      onDone();
      onClose();
    } catch (error_) {
      setError(
        error_ instanceof Error ? error_.message : "That did not go through.",
      );
      setPending(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && !pending && onClose()}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
        <form
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <DialogHeader className="text-left">
            <DialogTitle>Invoice {invoice.invoiceNumber}</DialogTitle>
            <DialogDescription>
              {total} for {orgName}.{" "}
              {orgInvoiceStatus(invoice.status).label}.
            </DialogDescription>
          </DialogHeader>
          <Button asChild variant="outline" className="min-h-10">
            <a
              href={`/api/organizations/${orgId}/billing-account/invoices/${invoice.id}/pdf`}
              target="_blank"
              rel="noopener noreferrer"
            >
              Download the invoice
            </a>
          </Button>
          {unpaid && (
            <Choice
              legend="What to do"
              value={action}
              onChange={setAction}
              options={[
                {
                  value: "transfer",
                  title: "They paid by bank transfer",
                  detail: "A part is fine. The full amount marks it paid.",
                  extra: (
                    <>
                      <TwoFields>
                        <TextField
                          label="Amount received"
                          prefix="₹"
                          type="number"
                          value={amount}
                          onChange={setAmount}
                        />
                        <TextField
                          label="Date it arrived"
                          type="date"
                          value={receivedOn}
                          onChange={setReceivedOn}
                        />
                      </TwoFields>
                      <TextField
                        label="Bank reference (UTR)"
                        hint="6 to 32 letters or digits."
                        value={utr}
                        onChange={setUtr}
                      />
                    </>
                  ),
                },
                {
                  value: "cancel",
                  title: "Cancel the invoice",
                  detail: "A credit note is made. This can’t be undone.",
                  extra: (
                    <Choice
                      legend="And the bookings on it"
                      value={mode}
                      onChange={setMode}
                      options={[
                        {
                          value: "REBILL",
                          title: "Bill them again",
                          detail: "They go on the next invoice.",
                        },
                        {
                          value: "FORGIVE",
                          title: "Forgive the amount",
                          detail: "We take the loss.",
                        },
                      ]}
                    />
                  ),
                },
              ]}
            />
          )}
          {(unpaid || draft) && (
            <div className="space-y-1.5">
              <Label htmlFor="invoice-reason">Why</Label>
              <Textarea
                id="invoice-reason"
                rows={2}
                value={reason}
                onChange={(event) => setReason(event.target.value)}
              />
              <p className="text-xs text-muted-foreground">
                At least 5 characters. Kept in the activity log.
              </p>
            </div>
          )}
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          <DialogFooter className="gap-2 sm:gap-0">
            <Button
              type="button"
              variant="outline"
              className="min-h-10"
              disabled={pending}
              onClick={onClose}
            >
              Close
            </Button>
            {(unpaid || draft) && (
              <Button
                type="submit"
                className="min-h-10"
                variant={action === "cancel" ? "destructive" : "default"}
                disabled={!ready || pending}
              >
                {submitLabel}
              </Button>
            )}
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
