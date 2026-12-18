"use client";

import { useState } from "react";
import { z } from "zod";

import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import type { ParkedCaptureRefundAction } from "@/lib/backoffice/needs-attention";
import { capturedAmountText } from "@/lib/payments/captured-amount";
import type { TypedConfirmWord } from "@/lib/ui/typed-confirm";
import { ReasonDialog } from "./money/ReasonDialog";
import { callOpsDoor, OpsDoorError } from "./money/ops-door";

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
  const result = refundAnswer.safeParse(data).data?.result;
  if (result?.amountMinor !== undefined && result.currency) {
    return `Refund of ${capturedAmountText(result.amountMinor, result.currency)} sent to the gateway`;
  }
  if (result?.captureStatus === "REFUNDED") {
    return "This capture is already refunded";
  }
  return "Refund sent to the gateway";
}

/** A refusal's toast: a refund already pending at the gateway, or a request it has not answered, is not a failure. */
function refundRefusedToast(err: unknown) {
  const description = err instanceof Error ? err.message : String(err);
  const code = err instanceof OpsDoorError ? err.code : null;
  if (code === "REFUND_IN_PROGRESS") {
    return { title: "Refund pending at the gateway", description };
  }
  if (code === "GATEWAY_UNANSWERED") {
    return { title: "No answer from the gateway yet", description };
  }
  return {
    title: "The refund didn't go through",
    description,
    variant: "destructive" as const,
  };
}

/** The body the dialog posts: the gateway payment, the operator's reason and the word they typed. */
export const parkedCaptureRefundRequest = (
  gatewayPaymentId: string,
  reason: string,
  confirm?: TypedConfirmWord,
) => ({ gatewayPaymentId, reason, ...(confirm ? { confirm } : {}) });

/** What the button and its dialog say for each step the row offers. */
function buttonCopy(action: ParkedCaptureRefundAction) {
  if (action.step === "resend_attempt") {
    return {
      label: "Send refund again",
      title: "Send the refund again",
      description: `The earlier request to refund ${action.heldText} got no answer from the gateway. This sends the same request under the same key, so the gateway either returns the refund it already made or makes it once; it cannot refund twice. Normal speed; the gateway keeps its fee.`,
      confirm: `Send ${action.heldText} again`,
    };
  }
  return {
    label: "Refund to source",
    title: "Refund to source",
    description: `Returns ${action.heldText} to the card or UPI it came from, at normal speed. The gateway keeps its fee. The row leaves this list when the gateway says the refund is processed.`,
    confirm: `Refund ${action.heldText}`,
  };
}

/**
 * "Refund to source" on a parked capture's Backlog row, or "Send refund again" for a request the gateway never
 * answered; disabled while the row is waiting for the gateway. `onSettled` re-reads the list after any answer.
 */
export function ParkedCaptureRefundButton({
  action,
  onSettled,
}: Readonly<{ action: ParkedCaptureRefundAction; onSettled?: () => void }>) {
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const { toast } = useToast();
  const copy = buttonCopy(action);
  const confirm = async (reason: string) => {
    setPending(true);
    try {
      const data = await callOpsDoor(
        PARKED_CAPTURE_REFUND_URL,
        parkedCaptureRefundRequest(
          action.gatewayPaymentId,
          reason,
          action.confirmWord,
        ),
      );
      toast({ title: refundSentToast(data) });
      setOpen(false);
    } catch (err) {
      toast(refundRefusedToast(err));
    } finally {
      setPending(false);
      onSettled?.();
    }
  };
  return (
    <>
      <Button
        size="sm"
        variant="outline"
        disabled={action.step === "waiting"}
        onClick={() => setOpen(true)}
      >
        {copy.label}
      </Button>
      <ReasonDialog
        open={open}
        onOpenChange={setOpen}
        title={copy.title}
        description={copy.description}
        confirmLabel={copy.confirm}
        pending={pending}
        requireTyped={action.confirmWord}
        warning={`This returns ${action.heldText} to the card or UPI it came from. A refund cannot be undone.`}
        onConfirm={(reason) => void confirm(reason)}
      />
    </>
  );
}
