"use client";

import {
  Facts,
  rupees,
} from "@/components/dashboard/backoffice/money/money-parts";
import { useDoor } from "@/components/dashboard/backoffice/money/ops-door";
import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import type { PayoutDetail } from "@/lib/backoffice/payout-detail-schema";
import { payoutApprovalWarning } from "@/lib/dashboard/hold-copy";
import { TYPED_CONFIRM_WORDS, typedWordFor } from "@/lib/ui/typed-confirm";

import { PAYOUTS_QUERY_KEY } from "./PayoutsList";
import { accountLine, payoutQueryKey } from "./payout-facts";

export type PayoutDecision = "approve" | "reject";

/**
 * Approves or rejects one payout waiting for approval. Both carry a reason; an
 * approval at or above the typed-confirm amount asks for APPROVE, which the
 * door requires too.
 */
export function PayoutDecisionDialog({
  payout,
  decision,
  livePayoutsEnabled,
  onClose,
}: Readonly<{
  payout: PayoutDetail;
  decision: PayoutDecision;
  livePayoutsEnabled: boolean;
  onClose: () => void;
}>) {
  const door = useDoor([[PAYOUTS_QUERY_KEY], payoutQueryKey(payout.id)]);
  const name = payout.expert.name ?? "this expert";
  const amount = rupees(payout.amountPaise);
  const owed = payout.recoveredPaise;
  const send = (body: Record<string, unknown>, done: string) =>
    door(
      `/api/admin/payouts/${payout.id}`,
      { action: decision, ...body },
      done,
    );

  if (decision === "reject") {
    return (
      <ConfirmDialog
        open
        onOpenChange={(open) => !open && onClose()}
        title={`Reject ${amount} to ${name}?`}
        description="No money moves. What is in it goes back to waiting and into a later payout."
        confirmLabel="Reject"
        tone="destructive"
        // The notice the expert gets carries this text.
        requireReason={{ label: `Why. ${name} gets this in an email` }}
        onConfirm={async ({ reason }) => {
          await send({ reason }, "Payout rejected");
        }}
      />
    );
  }
  return (
    <ConfirmDialog
      open
      wide
      onOpenChange={(open) => !open && onClose()}
      title={`Approve ${amount} to ${name}?`}
      description={`To ${accountLine(payout.account)}.`}
      confirmLabel={`Approve ${amount}`}
      requireReason={{ label: "Why" }}
      requireTyped={typedWordFor(
        TYPED_CONFIRM_WORDS.approve,
        payout.amountPaise,
      )}
      warning={payoutApprovalWarning(
        livePayoutsEnabled,
        owed > 0
          ? `${amount}, less the ${rupees(owed)} they owe us and any tax,`
          : `${amount}, less any tax,`,
        name,
      )}
      onConfirm={async ({ reason, typed }) => {
        await send(
          { reason, ...(typed ? { confirm: typed } : {}) },
          "Payout approved",
        );
      }}
    >
      <Facts
        items={[
          ["In this payout", amount],
          owed > 0 && ["Less what they owe us", `−${rupees(owed)}`],
          ["Less tax", "Worked out when it is sent"],
          ["Goes out", "With an hourly payout run, inside the day’s limits"],
          [
            "Can it be undone?",
            "Not once it’s sent. Before that, stopping or pausing payouts holds it",
          ],
        ]}
      />
    </ConfirmDialog>
  );
}
