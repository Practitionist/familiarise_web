"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { z } from "zod";

import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import type { ParkedCaptureRefundAction } from "@/lib/backoffice/needs-attention";
import { capturedAmountText } from "@/lib/payments/captured-amount";
import { ReasonDialog } from "./money/ReasonDialog";
import { callOpsDoor, isProposed, PROPOSED_TOAST } from "./money/ops-door";

export const PARKED_CAPTURE_REFUND_URL = "/api/admin/refunds/parked-capture";

const refundAnswer = z.object({
  result: z
    .object({
      amountMinor: z.number().int().positive().optional(),
      currency: z.string().optional(),
      captureStatus: z.string().optional(),
    })
    .optional(),
});

/** The toast after the door answers, naming what the server asked the gateway for. */
export function refundSentToast(data: Record<string, unknown>): string {
  if (isProposed(data)) return PROPOSED_TOAST;
  const result = refundAnswer.safeParse(data).data?.result;
  if (result?.amountMinor !== undefined && result.currency) {
    return `Refund of ${capturedAmountText(result.amountMinor, result.currency)} sent to the gateway`;
  }
  if (result?.captureStatus === "REFUNDED") {
    return "This capture is already refunded";
  }
  return "Refund sent to the gateway";
}

/** The body the dialog posts: the gateway payment and the operator's reason. */
export const parkedCaptureRefundRequest = (
  gatewayPaymentId: string,
  reason: string,
) => ({ gatewayPaymentId, reason });

/** "Refund to source" on a parked capture's Stuck work row; disabled while a refund is pending at the gateway. */
export function ParkedCaptureRefundButton({
  action,
}: Readonly<{ action: ParkedCaptureRefundAction }>) {
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const { toast } = useToast();
  const router = useRouter();
  const confirm = async (reason: string) => {
    setPending(true);
    try {
      const data = await callOpsDoor(
        PARKED_CAPTURE_REFUND_URL,
        parkedCaptureRefundRequest(action.gatewayPaymentId, reason),
      );
      toast({ title: refundSentToast(data) });
      setOpen(false);
    } catch (err) {
      toast({
        title: "The refund didn't go through",
        description: err instanceof Error ? err.message : String(err),
        variant: "destructive",
      });
    } finally {
      setPending(false);
      router.refresh();
    }
  };
  return (
    <>
      <Button
        size="sm"
        variant="outline"
        disabled={action.pending}
        onClick={() => setOpen(true)}
      >
        Refund to source
      </Button>
      <ReasonDialog
        open={open}
        onOpenChange={setOpen}
        title="Refund to source"
        description={`Returns ${action.heldText} to the card or UPI it came from, at normal speed. The gateway keeps its fee. The row leaves this list when the gateway says the refund is processed.`}
        confirmLabel={`Refund ${action.heldText}`}
        pending={pending}
        onConfirm={(reason) => void confirm(reason)}
      />
    </>
  );
}
