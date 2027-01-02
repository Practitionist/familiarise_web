"use client";

/**
 * One organisation invoice: download it, and for an admin note a bank
 * transfer, send a held draft, or cancel it. Every change asks why and for a
 * fresh sign-in at its own route.
 */
import { useState } from "react";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { CreditLines } from "@/components/dashboard/backoffice/invoices/InvoiceListView";
import { rupees } from "@/components/dashboard/backoffice/money/money-parts";
import {
  callOpsDoor,
  OpsDoorError,
} from "@/components/dashboard/backoffice/money/ops-door";
import {
  Choice,
  TextField,
  TwoFields,
} from "@/components/dashboard/form/fields";
import { DestructiveNotice } from "@/components/dashboard/TypedConfirm";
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
import { paiseToRupees, rupeesToPaise } from "@/lib/backoffice/rupees";
import { istDateKey } from "@/lib/compliance/ist-period";
import { orgInvoiceBadge } from "@/lib/labels/backoffice-labels";
import { formatCurrencyAmount } from "@/utils/formatting";

/** The bank's reference as the door takes it. */
const UTR = /^[A-Za-z0-9]{6,32}$/;
const UNPAID = new Set<OrgInvoiceRow["status"]>(["ISSUED", "OVERDUE"]);

type Action = "transfer" | "cancel";

const refusalText = (error: unknown): string => {
  if (
    error instanceof OpsDoorError &&
    error.code === "RECEIPT_EXCEEDS_OUTSTANDING"
  )
    return "That is more than the invoice still owes. Someone may have saved a payment meanwhile: close this and look at the invoice again.";
  return error instanceof Error ? error.message : "That did not go through.";
};

export function OrgInvoiceDialog({
  orgId,
  orgName,
  invoice,
  startWith = "",
  onClose,
  onDone,
}: Readonly<{
  orgId: string;
  orgName: string;
  invoice: Pick<
    OrgInvoiceRow,
    | "id"
    | "invoiceNumber"
    | "status"
    | "totalPaise"
    | "currency"
    | "outstandingPaise"
    | "settledByCreditNote"
    | "creditTaken"
    | "creditSent"
  >;
  startWith?: Action | "";
  onClose: () => void;
  /** Runs after any answer, since a refusal can mean the invoice moved on. */
  onDone: () => void;
}>) {
  const { can } = useBackofficeCapability();
  const { toast } = useToast();
  /** What it still owes: a transfer starts there and never goes past it. */
  const { outstandingPaise } = invoice;
  const [action, setAction] = useState<Action | "">(startWith);
  const [amount, setAmount] = useState(() => paiseToRupees(outstandingPaise));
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
  const amountOk = paise !== null && paise > 0 && paise <= outstandingPaise;
  const left = amountOk ? outstandingPaise - paise : null;
  const today = istDateKey(new Date());
  const dayOk = receivedOn !== "" && receivedOn <= today;
  const utrOk = UTR.test(utr.trim());
  const reasonOk = reason.trim().length >= 5;

  const ready =
    reasonOk &&
    (draft ||
      (action === "cancel" && mode !== "") ||
      (action === "transfer" && amountOk && dayOk && utrOk));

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
    if (!ready || pending) return;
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
        const answer = await callOpsDoor(`${base}/payments`, {
          utr: utr.trim(),
          amountPaise: paise,
          receivedOn,
          reason: why,
        });
        done =
          answer.invoicePaid === true
            ? `Saved. Invoice ${invoice.invoiceNumber} is paid`
            : "Saved. The rest of the invoice is still owed";
      }
      toast({ title: done });
      onDone();
      onClose();
    } catch (error_) {
      onDone();
      setError(refusalText(error_));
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
              {total} for {orgName}. {orgInvoiceBadge(invoice).label}
              {unpaid && `, ${rupees(outstandingPaise)} still owed`}.
              <CreditLines
                taken={invoice.creditTaken}
                sent={invoice.creditSent}
              />
            </DialogDescription>
          </DialogHeader>
          {/* A draft has no document until it is sent. */}
          {invoice.status !== "DRAFT" && (
            <Button asChild variant="outline" className="min-h-10">
              <a
                href={`/api/organizations/${orgId}/billing-account/invoices/${invoice.id}/pdf`}
                target="_blank"
                rel="noopener noreferrer"
              >
                Download the invoice
              </a>
            </Button>
          )}
          {draft && (
            <DestructiveNotice>
              {orgName} is told, and owes {total}, less any credit earlier
              invoices left. Once it is sent, it can only be cancelled, with a
              credit note.
            </DestructiveNotice>
          )}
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
                          problem={
                            amount !== "" && !amountOk
                              ? `Enter rupees, at most ${rupees(outstandingPaise)}.`
                              : null
                          }
                        />
                        <TextField
                          label="Date it arrived"
                          type="date"
                          max={today}
                          value={receivedOn}
                          onChange={setReceivedOn}
                          problem={
                            receivedOn !== "" && !dayOk
                              ? "It can’t be in the future."
                              : null
                          }
                        />
                      </TwoFields>
                      <TextField
                        label="Bank reference (UTR)"
                        hint="The transfer’s own number, on the bank statement."
                        value={utr}
                        onChange={setUtr}
                        problem={
                          utr.trim() !== "" && !utrOk
                            ? "It is 6 to 32 letters and digits, with no spaces."
                            : null
                        }
                      />
                      {left !== null && (
                        <p className="text-sm">
                          {left === 0
                            ? `The invoice is then paid, and ${orgName} gets a receipt.`
                            : `${rupees(left)} is still owed after this.`}
                        </p>
                      )}
                      <DestructiveNotice>
                        Check that the money is in our bank first. No money
                        moves: this tells our books it arrived, and it can’t be
                        taken back from here.
                      </DestructiveNotice>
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
