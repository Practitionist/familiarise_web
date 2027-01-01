"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { z } from "zod";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import {
  Facts,
  rupees,
} from "@/components/dashboard/backoffice/money/money-parts";
import { useDoor } from "@/components/dashboard/backoffice/money/ops-door";
import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { TextField } from "@/components/dashboard/form/fields";
import { Panel } from "@/components/dashboard/Panel";
import { Button } from "@/components/ui/button";
import {
  BANK_REFERENCE,
  BANK_REFERENCE_HINT,
} from "@/lib/backoffice/bank-reference";
import type { OrgDetail } from "@/lib/backoffice/org-detail";
import { rupeesToPaise } from "@/lib/backoffice/rupees";
import { istDateKey } from "@/lib/compliance/ist-period";
import { TYPED_CONFIRM_WORDS, typedWordFor } from "@/lib/ui/typed-confirm";

const recordedAnswer = z.object({ owedAfterPaise: z.number() });

/** Records one bank transfer that already arrived; its reference keeps a second press from counting it twice. */
function RecordTransferDialog({
  org,
  accountId,
  onClose,
}: Readonly<{ org: OrgDetail; accountId: string; onClose: () => void }>) {
  const router = useRouter();
  const door = useDoor([]);
  const [amount, setAmount] = useState("");
  const [reference, setReference] = useState("");
  const [receivedOn, setReceivedOn] = useState("");

  const owed = org.walletDebtPaise;
  const today = istDateKey(new Date());
  const paise = rupeesToPaise(amount);
  const amountOk = paise !== null && paise > 0 && paise <= owed;
  const dayOk = receivedOn !== "" && receivedOn <= today;
  const ready = amountOk && dayOk && BANK_REFERENCE.test(reference.trim());

  return (
    <ConfirmDialog
      open
      wide
      onOpenChange={(open) => !open && onClose()}
      title={`Record a bank transfer from ${org.name}`}
      description="Check that the money is in our bank account first. This only records it, and tells them."
      confirmLabel={amountOk ? `Record ${rupees(paise)}` : "Record it"}
      canConfirm={ready}
      requireReason={{
        label: "Why",
        placeholder: "For example: seen on our bank statement",
      }}
      requireTyped={
        amountOk ? typedWordFor(TYPED_CONFIRM_WORDS.approve, paise) : undefined
      }
      confirmFor={`${paise}:${reference.trim()}:${receivedOn}`}
      warning="This can’t be changed after."
      onConfirm={async ({ reason = "", typed }) => {
        await door(
          `/api/admin/billing-accounts/${accountId}/debt-repayments`,
          {
            amountPaise: paise,
            bankReference: reference.trim(),
            receivedOn,
            reason,
            ...(typed ? { confirm: typed } : {}),
          },
          (data) => {
            const answer = recordedAnswer.safeParse(data);
            if (!answer.success) return "Recorded";
            const left = answer.data.owedAfterPaise;
            return left > 0
              ? `Recorded. They still owe ${rupees(left)}`
              : "Recorded. They owe nothing more for it";
          },
        ).finally(() => router.refresh());
      }}
    >
      <div className="space-y-3">
        <TextField
          id="debt-amount"
          label="Amount received (₹)"
          inputMode="decimal"
          value={amount}
          onChange={setAmount}
          problem={
            amount !== "" && !amountOk
              ? `Enter rupees above zero, at most ${rupees(owed)}.`
              : null
          }
        />
        <TextField
          id="debt-reference"
          label="Bank reference (UTR)"
          hint={BANK_REFERENCE_HINT}
          value={reference}
          onChange={setReference}
        />
        <TextField
          id="debt-received-on"
          label="Date it arrived"
          type="date"
          max={today}
          value={receivedOn}
          onChange={setReceivedOn}
          problem={
            receivedOn !== "" && !dayOk ? "It can’t be in the future." : null
          }
        />
      </div>
      <Facts
        items={[
          ["They owe now", rupees(owed)],
          amountOk && ["They owe afterwards", rupees(owed - paise)],
        ]}
      />
    </ConfirmDialog>
  );
}

/** What an organisation owes for a wallet top-up its bank took back, and an admin's record of its bank transfer. */
export function OrgWalletDebt({ org }: Readonly<{ org: OrgDetail }>) {
  const { can } = useBackofficeCapability();
  const [open, setOpen] = useState(false);
  if (!org.billingAccount || org.walletDebtPaise <= 0) return null;
  return (
    <Panel title="They owe us">
      <div className="space-y-1 px-4 py-3 sm:px-5">
        <p className="text-xl font-semibold tabular-nums">
          {rupees(org.walletDebtPaise)}
        </p>
        <p className="text-[13px] text-muted-foreground">
          Their bank took back money they had added to their wallet. New
          bookings on their account wait until it’s paid.
        </p>
      </div>
      {can("payments.manage") && (
        <div className="flex justify-end border-t border-border px-4 py-3 sm:px-5">
          <Button
            variant="outline"
            className="min-h-10"
            onClick={() => setOpen(true)}
          >
            Record a bank transfer
          </Button>
        </div>
      )}
      {open && (
        <RecordTransferDialog
          org={org}
          accountId={org.billingAccount.id}
          onClose={() => setOpen(false)}
        />
      )}
    </Panel>
  );
}
