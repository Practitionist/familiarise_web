"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";

import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { fetchWithReauth } from "@/lib/auth/reauth-client";
import type { PayoutListItem } from "@/lib/backoffice/money-list-schemas";
import { payoutApprovalWarning } from "@/lib/dashboard/hold-copy";
import { TYPED_CONFIRM_WORDS, typedWordFor } from "@/lib/ui/typed-confirm";
import { formatCurrencyAmount } from "@/utils/formatting";

export type PayoutDecision = "approve" | "reject";

export interface DecidingPayout {
  payout: PayoutListItem;
  decision: PayoutDecision;
}

const COPY: Record<
  PayoutDecision,
  { title: string; confirm: string; reason: string; failure: string }
> = {
  approve: {
    title: "Approve payout",
    confirm: "Approve",
    reason: "Reason for approving",
    failure: "Failed to approve payout",
  },
  reject: {
    title: "Reject payout",
    confirm: "Reject",
    reason: "Reason for rejecting",
    failure: "Failed to reject payout",
  },
};

/** The route answers `{ success, message }`; a refusal carries its own words in `error`. */
async function decidePayout(
  id: string,
  decision: PayoutDecision,
  reason: string,
  confirm: string | undefined,
): Promise<void> {
  const response = await fetchWithReauth(`/api/admin/payouts/${id}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      action: decision,
      reason,
      ...(confirm ? { confirm } : {}),
    }),
  });
  if (!response.ok) {
    const error: { error?: string } = await response.json();
    throw new Error(error.error || COPY[decision].failure);
  }
}

/**
 * Approves or rejects one payout waiting for approval. Both decisions carry a
 * reason into the audit log; an approval at or above the typed-confirm amount
 * asks for APPROVE, which the door requires.
 */
export function PayoutDecisionDialog({
  deciding,
  livePayoutsEnabled,
  invalidate,
  onClose,
}: Readonly<{
  deciding: DecidingPayout;
  livePayoutsEnabled: boolean;
  /** The list's query key, read again once the decision lands. */
  invalidate: readonly unknown[];
  onClose: () => void;
}>) {
  const queryClient = useQueryClient();
  const { payout, decision } = deciding;
  const copy = COPY[decision];
  const amount = formatCurrencyAmount(payout.amountPaise, payout.currency);
  const typed =
    decision === "approve"
      ? typedWordFor(TYPED_CONFIRM_WORDS.approve, payout.amountPaise)
      : undefined;
  const decide = useMutation({
    mutationFn: ({ reason, confirm }: { reason: string; confirm?: string }) =>
      decidePayout(payout.id, decision, reason, confirm),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: [...invalidate] });
      void queryClient.invalidateQueries({
        queryKey: ["backoffice-nav-counts"],
      });
      onClose();
    },
  });

  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={copy.title}
      description={`${amount} to ${payout.consultantName}.`}
      confirmLabel={copy.confirm}
      tone={decision === "reject" ? "destructive" : "default"}
      requireReason={{ label: copy.reason }}
      requireTyped={typed}
      warning={
        decision === "approve"
          ? payoutApprovalWarning(
              livePayoutsEnabled,
              amount,
              payout.consultantName,
            )
          : undefined
      }
      onConfirm={async ({ reason, typed: confirm }) => {
        await decide.mutateAsync({ reason: reason ?? "", confirm });
      }}
    />
  );
}
