"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import type { ParkedCaptureRefundAction } from "@/lib/backoffice/needs-attention";
import { ReasonDialog } from "./money/ReasonDialog";
import { callOpsDoor, isProposed, PROPOSED_TOAST } from "./money/ops-door";

export const PARKED_CAPTURE_REFUND_URL = "/api/admin/refunds/parked-capture";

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
      toast({
        title: isProposed(data)
          ? PROPOSED_TOAST
          : `Refund of ${action.heldText} sent to the gateway`,
      });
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
