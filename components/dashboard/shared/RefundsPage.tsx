"use client";

import { useSearchParams } from "next/navigation";
import { useState } from "react";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { RefundDoorDialog } from "@/components/dashboard/backoffice/money/RefundDoorDialog";
import type { RefundDialogRequest } from "@/components/dashboard/backoffice/refunds/refund-needs";
import { RefundsList } from "@/components/dashboard/backoffice/refunds/RefundsList";
import { RefundsNeedsAction } from "@/components/dashboard/backoffice/refunds/RefundsNeedsAction";
import {
  DashboardContent,
  PageHeader,
} from "@/components/dashboard/PageScaffold";
import { Button } from "@/components/ui/button";

/**
 * Refunds. A viewer who may send refunds reads the ones left for a person
 * first, the set the Refunds badge counts, then every refund; a viewer who may
 * only read sees the list alone.
 */
export function RefundsPage() {
  const { can } = useBackofficeCapability();
  const params = useSearchParams();
  const canRefund = can("refunds.manage");
  const linkedPayment = params.get("paymentId");
  // A booking's actions link here with `?door=issue&paymentId=…`.
  const [dialog, setDialog] = useState<RefundDialogRequest | null>(
    canRefund && params.get("door") === "issue" && linkedPayment
      ? { door: "issue", paymentId: linkedPayment }
      : null,
  );

  return (
    <>
      <PageHeader
        title="Refunds"
        description={
          canRefund
            ? "What went back to people, and what the system couldn’t finish."
            : "What went back to people."
        }
        actions={
          canRefund && (
            <>
              <Button
                variant="outline"
                onClick={() => setDialog({ door: "credits" })}
              >
                Give sessions back
              </Button>
              <Button
                variant="outline"
                onClick={() => setDialog({ door: "issue" })}
              >
                Refund a payment
              </Button>
            </>
          )
        }
      />
      <DashboardContent>
        {canRefund && <RefundsNeedsAction onRefund={setDialog} />}
        <RefundsList />
      </DashboardContent>
      <RefundDoorDialog
        key={`${dialog?.door}-${dialog?.paymentId ?? ""}-${dialog?.occurrenceId ?? ""}-${dialog?.topUpRef ?? ""}`}
        door={dialog?.door ?? null}
        presetPaymentId={dialog?.paymentId}
        presetOccurrenceId={dialog?.occurrenceId}
        presetAmountRupees={dialog?.amountRupees}
        presetTopUpRef={dialog?.topUpRef}
        onClose={() => setDialog(null)}
      />
    </>
  );
}
