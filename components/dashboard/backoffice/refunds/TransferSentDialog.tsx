"use client";

import { useState } from "react";

import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { callOpsDoor } from "@/components/dashboard/backoffice/money/ops-door";
import { TextField } from "@/components/dashboard/form/fields";
import { Checkbox } from "@/components/ui/checkbox";
import { useToast } from "@/hooks/use-toast";
import {
  BANK_REFERENCE,
  BANK_REFERENCE_HINT,
} from "@/lib/backoffice/bank-reference";
import { TYPED_CONFIRM_WORDS, typedWordFor } from "@/lib/ui/typed-confirm";
import { formatCurrencyAmount } from "@/utils/formatting";

import type { TransferToRecord } from "./refund-needs";

/** Records a transfer an admin already made of money we owe back; it sends no money itself. */
export function TransferSentDialog({
  transfer,
  onClose,
  onSettled,
}: Readonly<{
  /** The item as it was pressed: the amount the admin read and sent. */
  transfer: TransferToRecord;
  onClose: () => void;
  onSettled: () => void;
}>) {
  const { toast } = useToast();
  const [reference, setReference] = useState("");
  const [sentOn, setSentOn] = useState("");
  const [payerAsked, setPayerAsked] = useState(false);
  const { name, amountPaise, door, payee, payerAsks } = transfer;
  const amount = formatCurrencyAmount(amountPaise, "INR");
  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={`Did you send ${name} ${amount}?`}
      description="Send it from our bank account first. This only records it, and tells them."
      confirmLabel={`I sent ${amount}`}
      canConfirm={
        BANK_REFERENCE.test(reference.trim()) &&
        sentOn !== "" &&
        (!payerAsks || payerAsked)
      }
      requireReason={{}}
      requireTyped={typedWordFor(TYPED_CONFIRM_WORDS.pay, amountPaise)}
      confirmFor={`${Object.values(payee).join(":")}:${amountPaise}`}
      warning="This can’t be changed after."
      onConfirm={async ({ reason, typed }) => {
        // A refusal can mean someone recorded it first, so the list is read again either way.
        await callOpsDoor(door, {
          ...payee,
          amountPaise,
          bankReference: reference.trim(),
          sentOn,
          reason,
          ...(typed ? { confirm: typed } : {}),
          ...(payerAsks ? { payerAsked } : {}),
        }).finally(onSettled);
        toast({ title: "Recorded" });
        onClose();
      }}
    >
      <div className="space-y-3">
        <TextField
          id="transfer-reference"
          label="Bank reference (UTR)"
          hint={BANK_REFERENCE_HINT}
          value={reference}
          onChange={setReference}
        />
        <TextField
          id="transfer-sent-on"
          label="Date you sent it"
          type="date"
          value={sentOn}
          onChange={setSentOn}
        />
        {payerAsks && (
          <div className="flex items-start gap-2 text-sm">
            <Checkbox
              id="transfer-payer-asked"
              checked={payerAsked}
              onCheckedChange={(next) => setPayerAsked(next === true)}
              className="mt-0.5"
            />
            <label htmlFor="transfer-payer-asked">
              They asked for this, and the account or UPI ID is in their own
              name. Don’t write its number here.
            </label>
          </div>
        )}
      </div>
    </ConfirmDialog>
  );
}
