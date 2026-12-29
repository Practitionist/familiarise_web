"use client";

import { useState } from "react";

import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { callOpsDoor } from "@/components/dashboard/backoffice/money/ops-door";
import { TextField } from "@/components/dashboard/form/fields";
import { useToast } from "@/hooks/use-toast";
import {
  BANK_REFERENCE,
  BANK_REFERENCE_HINT,
} from "@/lib/backoffice/bank-reference";
import { TYPED_CONFIRM_WORDS, typedWordFor } from "@/lib/ui/typed-confirm";
import { formatCurrencyAmount } from "@/utils/formatting";

import type { RefundNeed } from "./refund-needs";

/** Records the transfer an admin already made for a returned bank fee or a session's pay given back; it sends no money itself. */
export function FeeSentDialog({
  credit,
  onClose,
  onSettled,
}: Readonly<{
  /** The item as it was pressed: the amount the admin read and sent. */
  credit: NonNullable<RefundNeed["feeCredit"]>;
  onClose: () => void;
  onSettled: () => void;
}>) {
  const { toast } = useToast();
  const [reference, setReference] = useState("");
  const [sentOn, setSentOn] = useState("");
  const { rail, payeeId, name, amountPaise } = credit;
  const amount = formatCurrencyAmount(amountPaise, "INR");
  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={`Did you send ${name} ${amount}?`}
      description="Send it from our bank account first. This only records it, and tells them."
      confirmLabel={`I sent ${amount}`}
      canConfirm={BANK_REFERENCE.test(reference.trim()) && sentOn !== ""}
      requireReason={{}}
      requireTyped={typedWordFor(TYPED_CONFIRM_WORDS.pay, amountPaise)}
      confirmFor={`${payeeId}:${amountPaise}`}
      warning="This can’t be changed after."
      onConfirm={async ({ reason, typed }) => {
        // A refusal can mean someone recorded it first, so the list is read again either way.
        await callOpsDoor("/api/admin/dispute-fee-credits", {
          rail,
          payeeId,
          amountPaise,
          bankReference: reference.trim(),
          sentOn,
          reason,
          ...(typed ? { confirm: typed } : {}),
        }).finally(onSettled);
        toast({ title: "Recorded" });
        onClose();
      }}
    >
      <div className="space-y-3">
        <TextField
          id="fee-sent-reference"
          label="Bank reference (UTR)"
          hint={BANK_REFERENCE_HINT}
          value={reference}
          onChange={setReference}
        />
        <TextField
          id="fee-sent-on"
          label="Date you sent it"
          type="date"
          value={sentOn}
          onChange={setSentOn}
        />
      </div>
    </ConfirmDialog>
  );
}
